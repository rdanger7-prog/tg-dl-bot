// Telegram All-in-One Downloader & File-to-Link Bot v2 (Cloudflare Workers + GitHub Actions)
//
// Worker Variables & Secrets:
//   BOT_TOKEN   Telegram Bot Token (Secret)
//   ADMIN_ID    Super-admin numeric Telegram user ID (Text)
//   GH_TOKEN    GitHub fine-grained token (Actions: R/W, Contents: R/W) (Secret)
//   GH_REPO     username/repo-name (Text)
//   RUNNER_KEY  Secret key shared with GitHub Actions (Secret)
//   STORE_CHAT  Private storage channel ID (-100...) for File -> Link (Text)
//   ARCHIVE_CHAT Janfada archive channel ID (-100...) for automation (Text)
//   AUTO_KEY    Shared secret for Janfada automation internal endpoints (Secret)
//   MAIN_BOT / POST_BOT  Service bindings to janfadaxxx / janfada-post-bot
//   AI          Workers AI binding (free tier only; auto Persian subtitles)

const GH_API = 'https://api.github.com';
const DL_PUBLIC_BASE = 'https://dl.janfadaxxx.fun'; // public direct-link host (custom domain on this Worker)
function dlPublicUrl(u) { try { const x = new URL(u); if ((x.host === 'tg-dl-bot.r-danger7.workers.dev' || x.host === 'dl.janfadaxxx.fun') && x.pathname.startsWith('/dl/')) return DL_PUBLIC_BASE + x.pathname + x.search; } catch {} return u; }
const ACTIVE = ['starting', 'downloading', 'uploading'];
// Restart (شروع مجدد) is only for a film still being fetched from its
// source. Once processing/upload starts, restarting would duplicate
// outputs, so the button disappears and the handler refuses too.
const RESTARTABLE_KINDS = ['tr', 'st', 'dl', 'yt', 'tw'];
const RESTART_CONFIRM_MS = 30 * 1000; // second tap confirms (progress is lost)
const RESTART_COOLDOWN_MS = 45 * 1000; // let the fresh runner actually start
const START_TIMEOUT = 15 * 60 * 1000;
const HB_TIMEOUT = 5 * 60 * 1000;
const LINK_MAX = 2000 * 1024 * 1024;
const SUBREQUEST_BUDGET = 46;
const NEVER_SEC = 4102444800; // 2100-01-01 (0 hours = never delete)
const OPT_TTL = 2 * 3600 * 1000; // pending per-link options panel lifetime
const STREAM_MIN_BYTES = 20 * 1024 * 1024; // stream: hide videos <= 20 MB (junk/previews)
const AI_DAILY_NEURON_CAP = 9500; // stay inside the 10,000/day free allocation
const WHISPER_NEURONS_PER_MIN = 46.63;
const M2M100_NEURONS_PER_M_TOKENS = 31050;

const DEFAULT_CFG = {
  dl: { max: 2, threads: 8 },
  tr: { max: 3 },
  yt: { max: 2 },
  link_hours: 24,
};

// Buttons under an active job's progress message. «شروع مجدد» only
// while the source download is still running (starting/downloading,
// not processing/uploading); queued and uploading jobs keep cancel
// only, so the button is never decorative.
export function activeJobButtons(j) {
  if (!j) return [];
  const cancel = { text: '❌ لغو', callback_data: `cancel:${j.id}`, style: 'danger' };
  const canRestart = RESTARTABLE_KINDS.includes(j.kind) &&
    ['starting', 'downloading'].includes(j.status) &&
    j.phase !== 'processing' &&
    !(j.prog && j.prog.video && j.prog.video.state === 'done');
  return [canRestart
    ? [{ text: '🔁 شروع مجدد', callback_data: `restart:${j.id}`, style: 'primary' }, cancel]
    : [cancel]];
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/dl/')) return serveDownload(request, env, ctx, url);
    if (!env.BOT_DO) return new Response('Missing BOT_DO binding', { status: 500 });
    const stub = env.BOT_DO.get(env.BOT_DO.idFromName('main'));
    return stub.fetch(request);
  },
};

export class BotDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.ticking = null;
    this.again = false;
    state.blockConcurrencyWhile(() => this.load());
  }

  async load() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, j TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, l TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS probes (id TEXT PRIMARY KEY, p TEXT)');
    this.kv = {};
    for (const r of this.sql.exec('SELECT k, v FROM kv').toArray()) this.kv[r.k] = r.v;
    this.jobs = new Map();
    for (const r of this.sql.exec('SELECT j FROM jobs').toArray()) { const j = JSON.parse(r.j); this.jobs.set(j.id, j); }
    this.links = new Map();
    for (const r of this.sql.exec('SELECT l FROM links').toArray()) { const l = JSON.parse(r.l); this.links.set(l.id, l); }
    this.probes = new Map();
    for (const r of this.sql.exec('SELECT p FROM probes').toArray()) { const p = JSON.parse(r.p); this.probes.set(p.id, p); }

    const saved = this.getJSON('cfg', {});
    this.cfg = {
      dl: { ...DEFAULT_CFG.dl, ...(saved.dl || {}) },
      tr: { ...DEFAULT_CFG.tr, ...(saved.tr || {}) },
      yt: { ...DEFAULT_CFG.yt, ...(saved.yt || {}) },
      link_hours: Number(saved.link_hours ?? DEFAULT_CFG.link_hours),
    };
    this.admins = new Set(this.getJSON('admins', []).map(String));
    this.users = new Set(this.getJSON('users', []).map(String));
  }

  setKV(k, v) { this.kv[k] = v; this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v); }
  delKV(k) { delete this.kv[k]; this.sql.exec('DELETE FROM kv WHERE k = ?', k); }
  getJSON(k, def) { try { return this.kv[k] ? JSON.parse(this.kv[k]) : def; } catch { return def; } }
  setJSON(k, v) { this.setKV(k, JSON.stringify(v)); }
  saveJob(j) { this.jobs.set(j.id, j); this.sql.exec('INSERT OR REPLACE INTO jobs (id, j) VALUES (?, ?)', j.id, JSON.stringify(j)); }
  dropJob(id) { this.jobs.delete(id); this.sql.exec('DELETE FROM jobs WHERE id = ?', id); }
  saveLink(l) { this.links.set(l.id, l); this.sql.exec('INSERT OR REPLACE INTO links (id, l) VALUES (?, ?)', l.id, JSON.stringify(l)); }
  dropLink(id) { this.links.delete(id); this.sql.exec('DELETE FROM links WHERE id = ?', id); }
  saveProbe(p) { this.probes.set(p.id, p); this.sql.exec('INSERT OR REPLACE INTO probes (id, p) VALUES (?, ?)', p.id, JSON.stringify(p)); }
  dropProbe(id) { this.probes.delete(id); this.sql.exec('DELETE FROM probes WHERE id = ?', id); }

  isSuperAdmin(uid) { return String(uid) === String(this.env.ADMIN_ID || ''); }
  isAdmin(uid) { return this.isSuperAdmin(uid) || this.admins.has(String(uid)); }
  isAllowed(uid) { return this.isAdmin(uid) || this.users.has(String(uid)); }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/setwebhook') {
      const hookUrl = `${url.origin}/webhook`;
      const r = await tg(this.env, 'setWebhook', {
        url: hookUrl,
        allowed_updates: ['message', 'callback_query', 'my_chat_member'],
      });
      await tg(this.env, 'setMyCommands', {
        commands: [
          { command: 'start', description: '🚀 شروع' },
          { command: 'stream', description: '📡 دانلود استریم' },
          { command: 'queue', description: '📋 وضعیت صف دانلود' },
          { command: 'admin', description: '⚙️ پنل مدیریت' },
        ],
      });
      await tg(this.env, 'setChatMenuButton', { menu_button: { type: 'commands' } });
      this.setKV('base', url.origin);
      return json({ ok: r.ok, webhook: hookUrl, menu_set: true, result: r });
    }
    if (url.pathname === '/webhook' && request.method === 'POST') {
      if (this.kv.base !== url.origin) this.setKV('base', url.origin);
      const update = await request.json().catch(() => ({}));
      await this.handleUpdate(update);
      return new Response('ok');
    }
    if (url.pathname.startsWith('/hook/') && request.method === 'POST') {
      return this.handleRunnerHook(request, url.pathname);
    }
    if(url.pathname==='/internal/rss-busy'&&request.method==='POST'){if(!this.env.AUTO_KEY||request.headers.get('x-auto-key')!==this.env.AUTO_KEY)return json({ok:false},403);const q=await request.json();if(!/^[a-zA-Z0-9_-]{1,64}$/.test(q.film_key||''))return json({ok:false},400);return json({ok:true,busy:this.rssBusy(q.film_key,q.nb_url,q.hash)})}
    if (url.pathname === '/internal/intake' && request.method === 'POST') {
      return this.handleInternalIntake(request);
    }
    if (url.pathname === '/internal/stream-intake' && request.method === 'POST') {
      return this.handleInternalStreamIntake(request);
    }
    if (url.pathname.startsWith('/ai/') && request.method === 'POST') {
      return this.handleAi(request, url);
    }
    return new Response('Telegram Downloader & File2Link Bot v2 is running.');
  }

  // ==================== Telegram Updates ====================
  async handleUpdate(upd) {
    if (upd.my_chat_member) {
      const cm = upd.my_chat_member;
      if (cm.chat.type === 'channel' && this.isAdmin(cm.from.id)) {
        if (cm.new_chat_member?.status === 'administrator') {
          await tg(this.env, 'sendMessage', {
            chat_id: cm.from.id,
            parse_mode: 'HTML',
            text:
              `✅ ربات ادمین کانال <b>«${escHtml(cm.chat.title || '')}»</b> شد.\n` +
              `🆔 آیدی کانال: <code>${cm.chat.id}</code>\n\n` +
              `این عدد را در کلودفلر به اسم <code>STORE_CHAT</code> (نوع Text) اضافه کنید و Deploy بزنید.`,
          });
        }
      }
      return;
    }

    if (upd.callback_query) {
      const cq = upd.callback_query;
      const uid = String(cq.from.id);
      const chatId = cq.message.chat.id;
      const msgId = cq.message.message_id;
      const data = cq.data || '';

      if (!this.isAllowed(uid)) {
        return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ دسترسی ندارید.', show_alert: true });
      }

      if (data === 'dlqueue') {
        if (!this.isAdmin(uid)) {
          return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ فقط ادمین دسترسی دارد.', show_alert: true });
        }
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '📋 وضعیت صف دانلود' });
        await tg(this.env, 'sendMessage', {
          chat_id: chatId, parse_mode: 'HTML', text: this.queueStatusText(),
          reply_markup: { inline_keyboard: [...this.recoveryRows(),[{ text: '🔄 تازه‌سازی وضعیت صف', callback_data: 'dlqueue', style: 'primary' }]] },
        });
        return;
      }

      if (data.startsWith('cancel:')) {
        const id = data.split(':')[1];
        const j = this.jobs.get(id);
        if (!j) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'این کار دیگر فعال نیست.' });
        if (!this.isAdmin(uid) && String(j.chat_id) !== uid) {
          return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ دسترسی ندارید.', show_alert: true });
        }
        await this.cancelJob(j);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'لغو شد ✅' });
        await tg(this.env, 'editMessageText', { chat_id: j.chat_id, message_id: j.msg_id, text: '❌ عملیات لغو شد.' });
        return;
      }

      if (data.startsWith('restart:')) {
        await this.handleRestartCallback(cq, uid, data.split(':')[1]);
        return;
      }

      if(data.startsWith('stoplink:'))return this.stopLink(cq,data.split(':')[1]);
      if (data.startsWith('delrec')) {
        await this.handleDeleteRec(cq, uid, data);
        return;
      }
      if (data.startsWith('auto_retry:')) {
        if (!this.isAdmin(uid)) {
          return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ دسترسی ندارید.', show_alert: true });
        }
        const rec = this.loadAuto(data.split(':')[1]);
        if (!rec) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'رکورد اتوماسیون پیدا نشد.', show_alert: true });
        if (rec.status === 'done' && !missingOutputKeys(rec).length) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'قبلاً کامل شده ✅' });
        if (rec.status === 'awaiting_outputs' || rec.status === 'retrying') return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⏳ هنوز خروجی‌های فیلم آماده نشده‌اند.', show_alert: true });
        if (rec.status === 'running') return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'در حال انجامه ⏳' });
        // Missing outputs: rescue only the incomplete stages first
        // (fixout queue / explicit re-download), automation after.
        // Complete outputs (incl. healable direct message): automation.
        const msg = await this.retryAllInternal(rec);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: msg });
        return;
      }

      if (data.startsWith('outall:')) {
        await this.handleRetryAll(cq, uid, data.split(':')[1]);
        return;
      }

      if (data.startsWith('out:')) {
        const [, jobId, key] = data.split(':');
        await this.handleOutputTap(cq, uid, jobId, key);
        return;
      }

      if (data.startsWith('stdl:')) {
        const [, pid, optIdx] = data.split(':');
        const p = this.probes.get(pid);
        if (!p) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⏳ منقضی شده، لینک را دوباره بفرستید.', show_alert: true });
        if (optIdx === 'cancel') {
          this.dropProbe(pid);
          await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'لغو شد' });
          await tg(this.env, 'editMessageText', { chat_id: chatId, message_id: msgId, text: '❌ دانلود لغو شد.' });
          return;
        }
        if (optIdx === 'all') { // show the <=100MB ones too, on request
          await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '📋 نمایش همه کیفیت‌ها' });
          await this.sendStreamOptions(p, true);
          return;
        }
        const opt = (p.options || [])[Number(optIdx)];
        if (!opt) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'گزینه نامعتبر است.' });
        this.dropProbe(pid);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: `📡 کیفیت انتخاب شد: ${opt.label}` });
        await tg(this.env, 'editMessageText', { chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
          text: `📡 <b>کیفیت انتخاب شد:</b> ${escHtml(opt.label)} — ${escHtml(opt.size_txt || '')}\n👇 حالا گزینه‌های دانلود را تنظیم کنید:` });
        await this.createOptPanel({
          uid, chat_id: chatId, kind: 'st', url: p.url,
          title: p.title || '🎬 فیلم استریم', custom_name: p.custom_name || '',
          stream: { ...opt.spec, label: opt.label, size_txt: opt.size_txt || '' },
          ...nbFieldsFrom(p),
        });
        return;
      }

      if (data.startsWith('ytdl:')) {
        const [, pid, optIdx] = data.split(':');
        const p = this.probes.get(pid);
        if (!p) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⏳ منقضی شده، لینک را دوباره بفرستید.', show_alert: true });
        if (optIdx === 'cancel') {
          this.dropProbe(pid);
          await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'لغو شد' });
          await tg(this.env, 'editMessageText', { chat_id: chatId, message_id: msgId, text: '❌ دانلود لغو شد.' });
          return;
        }
        const opt = (p.options || [])[Number(optIdx)];
        if (!opt) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'گزینه نامعتبر است.' });
        this.dropProbe(pid);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: `⬇️ شروع دانلود ${opt.label}` });
        const j = this.addJob({
          kind: p.site,
          chat_id: chatId,
          msg_id: msgId,
          url: p.url,
          title: p.title || 'Video',
          custom_name: p.custom_name || '',
          cover_file_id: p.cover_file_id || '',
          ...nbFieldsFrom(p),
          opts: { format: opt.format, mode: opt.mode, subtitle: !!p.subtitle, cover_mode: p.cover_mode || '', intro: p.intro !== false, outro: p.outro !== false, watermark: p.watermark !== false, wm_pos: p.wm_pos || 'tl', wm_pos: p.wm_pos || 'tl' },
        });
        this.precreateAuto(j);
        await this.updateQueuedMsg(j);
        await this.tick();
        return;
      }

      if (data === 'rename_post') {
        this.setJSON(`wait:${uid}`, { action: 'rename_post', chat_id: chatId, msg_id: msgId });
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'کپشن جدید را ارسال کنید ✏️' });
        await tg(this.env, 'sendMessage', {
          chat_id: chatId,
          reply_to_message_id: msgId,
          parse_mode: 'HTML',
          text: '✏️ <b>کپشن جدید را بفرستید</b> (برای لغو /cancel بزنید):\n<i>نام واقعی فایل قبل از آپلود، از پنل گزینه‌ها تنظیم می‌شود.</i>',
        });
        return;
      }

      if (data.startsWith('opt:')) {
        await this.handleOptCallback(cq, uid, chatId, msgId, data);
        return;
      }

      if (!this.isAdmin(uid)) {
        return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ فقط ادمین دسترسی دارد.', show_alert: true });
      }
      await this.handleAdminCallback(cq, uid, chatId, msgId, data);
      return;
    }

    const msg = upd.message;
    if (!msg || !msg.from) return;
    const chatId = msg.chat.id;
    const uid = String(msg.from.id);
    const text = (msg.text || '').trim();

    if (!this.isAllowed(uid)) {
      await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: `⛔ این ربات خصوصی است.\n🆔 آیدی عددی شما: <code>${uid}</code>`,
      });
      return;
    }

    // Handle pending interactive input (rename, manual hours, cookies, user management)
    const wait = this.getJSON(`wait:${uid}`, null);
    if (wait) {
      if (text === '/cancel') {
        this.setKV(`wait:${uid}`, '');
        const pending = wait.pid ? this.getPending(wait.pid) : null;
        if (pending) {
          await tg(this.env, 'sendMessage', { chat_id: chatId, text: '↩️ برگشتیم به پنل گزینه‌ها.' });
          await this.editOptPanel(pending);
        } else {
          await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ عملیات لغو شد.' });
        }
        return;
      }
      const handled = await this.handleWaitInput(uid, chatId, msg, wait);
      if (handled) return;
    }

    if (text === '/start' || text === '/help') {
      const expStr = this.cfg.link_hours === 0 ? 'دائمی' : `${this.cfg.link_hours} ساعته`;
      await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          '🚀 <b>سلام! به ربات همه‌کاره دانلودر خوش آمدید.</b>\n\n' +
          '📥 <b>لینک مستقیم:</b>\n' +
          '• لینک بفرستید؛ قبل از دانلود پنل گزینه‌ها می‌آید: <b>✏️ نام فیلم، 🖼️ کاور، 🎙️ زیرنویس فارسی خودکار</b>\n' +
          '• خروجی: <b>تامبنیل ۳۰تایی + تیزر ۳۰ ثانیه‌ای + ویدیو</b>\n\n' +
          '🎬 <b>یوتیوب و ایکس (توییتر):</b>\n' +
          '• لینک ویدیو را بفرستید، گزینه‌ها را تنظیم کنید و بعد کیفیت را با <b>حجم دقیق</b> انتخاب کنید.\n\n' +
          '📡 <b>استریم:</b>\n' +
          '• لینک صفحه‌ای که دکمه دانلود ندارد و فقط پخش می‌کند را با <code>/stream لینک</code> بفرستید؛ کیفیت‌ها با حجم (فقط بالای ۲۰ مگابایت) نمایش داده می‌شوند.\n\n' +
          '🧲 <b>تورنت:</b>\n' +
          '• لینک مگنت (<code>magnet:?...</code>) یا فایل <code>.torrent</code> بفرستید.\n\n' +
          (this.isAdmin(uid)
            ? '🤖 <b>اتوماسیون جانفدا:</b>\n• لینک NaughtyBlog + مگنت رو با هم توی <b>یه پیام</b> بفرست؛ اسم فیلم خودکار می‌شه و دانلود که تموم شد، پیش‌نمایش کامل با کاور و اطلاعات و هر چهار لینک خودش توی ربات پست‌ساز میاد.\n• چند فیلم پشت سر هم بفرست و هرکدوم رو شروع کن؛ یکی‌یکی به ترتیب دانلود می‌شن و بقیه توی صف می‌مونن. وضعیت صف: /queue\n\n'
            : '') +
          '🔗 <b>تبدیل فایل به لینک مستقیم:</b>\n' +
          `• هر فایلی (تا ۲ گیگابایت) بفرستید تا لینک مستقیم (${expStr}) بگیرید.\n\n` +
          (this.isAdmin(uid) ? '⚙️ پنل مدیریت: /admin' : ''),
      });
      return;
    }

    if (text === '/stream' || text.startsWith('/stream ') || text === '/st' || text.startsWith('/st ')) {
      const arg = text.replace(/^\/(stream|st)\s*/i, '').trim();
      const [rawS, ...nameS] = arg.split('|');
      const sUrl = (rawS || '').trim();
      if (!/^https?:\/\/\S+$/i.test(sUrl)) {
        this.setJSON(`wait:${uid}`, { action: 'stream_url' });
        await tg(this.env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML',
          text: '📡 <b>لینک صفحه استریم را بفرستید</b>\nصفحه‌ای که دکمه دانلود ندارد و فقط فیلم را پخش می‌کند.\n<i>برای لغو /cancel بزنید.</i>' });
        return;
      }
      await this.startStreamProbe(uid, chatId, sUrl, nameS.join('|').trim());
      return;
    }

    if (text === '/queue') {
      if (!this.isAdmin(uid)) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '⛔ فقط ادمین‌ها به وضعیت صف دانلود دسترسی دارند.' });
        return;
      }
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML', text: this.queueStatusText(),
        reply_markup: { inline_keyboard: [...this.recoveryRows(),[{ text: '🔄 تازه‌سازی وضعیت صف', callback_data: 'dlqueue', style: 'primary' }]] },
      });
      return;
    }

    if (text === '/admin' || text === '/panel' || text === '/settings') {
      if (!this.isAdmin(uid)) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '⛔ فقط ادمین‌ها به پنل مدیریت دسترسی دارند.' });
        return;
      }
      await this.sendAdminPanel(chatId);
      return;
    }

    // 1. Handle .torrent file
    if (msg.document && (msg.document.file_name || '').toLowerCase().endsWith('.torrent')) {
      await this.createOptPanel({
        uid, chat_id: chatId, kind: 'tr', torrent_file_id: msg.document.file_id,
        title: msg.document.file_name.replace(/\.torrent$/i, ''),
      });
      return;
    }

    // 2. Handle File -> Direct Link
    const media = pickMedia(msg);
    if (media) {
      if (!this.env.STORE_CHAT) {
        await tg(this.env, 'sendMessage', {
          chat_id: chatId, parse_mode: 'HTML',
          text: '🗄 کانال ذخیره (<code>STORE_CHAT</code>) تنظیم نشده است.',
        });
        return;
      }
      if (media.size > LINK_MAX) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ حداکثر حجم برای تبدیل فایل به لینک ۲ گیگابایت است.' });
        return;
      }
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId, text: '⏳ در حال ثبت فایل برای ساخت لینک مستقیم...', reply_to_message_id: msg.message_id,
      });
      const j = this.addJob({
        kind: 'tolink', chat_id: chatId, msg_id: statusMsg.result.message_id,
        rid: msg.message_id, title: media.name || 'file', custom_name: '',
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    // Phase 2 intake: a NaughtyBlog link + a magnet in one message (either
    // order, anywhere in the text; Carter supplies the magnet himself).
    // Exactly one of each + admin -> options panel immediately, metadata
    // extraction runs async behind it. Multiples -> diagnostic + plain
    // magnet panel with the first magnet. Magnet-only / NB-only messages
    // fall through to the unchanged flows below.
    const nbParsed = parseNbMagnetMessage(text);
    if (nbParsed.magnet && (nbParsed.multiple && (nbParsed.nbUrl || nbParsed.magnets.length > 1))) {
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: `⚠️ چند مگنت/لینک NaughtyBlog توی یک پیام پیدا شد (مگنت: ${nbParsed.magnets.length}، NaughtyBlog: ${nbParsed.nbUrls.length})؛ ` +
          'برای جلوگیری از اشتباه، فقط <b>اولین مگنت</b> بدون اتوماسیون فاز ۲ باز شد. هر جفت مگنت + NaughtyBlog را جدا بفرست.',
      });
      await this.createOptPanel({
        uid, chat_id: chatId, kind: 'tr', url: nbParsed.magnet,
        title: magnetTitle(nbParsed.magnet, nbParsed.manualName), custom_name: nbParsed.manualName,
      });
      return;
    }
    if (nbParsed.phase2) {
      if (!this.isAdmin(uid)) {
        // Automation is admin-only (Phase 1 rule); plain magnet panel.
        await this.createOptPanel({
          uid, chat_id: chatId, kind: 'tr', url: nbParsed.magnet,
          title: magnetTitle(nbParsed.magnet, nbParsed.manualName), custom_name: nbParsed.manualName,
        });
        return;
      }
      // Dispatch extraction immediately on message receipt, in
      // parallel with sending the panel (applyExtractResult retries
      // briefly if a cache hit lands before the panel is saved).
      const pid = randomHex(5);
      this.state.waitUntil(this.extractNbMeta(pid, nbParsed.nbUrl)
        .catch((e) => console.error('nb extract', e)));
      await this.createOptPanel({
        id: pid,
        uid, chat_id: chatId, kind: 'tr', url: nbParsed.magnet,
        title: magnetTitle(nbParsed.magnet, nbParsed.manualName),
        custom_name: nbParsed.manualName
          ? normalizeManualFilename(nbParsed.manualName).name : '',
        nb_url: nbParsed.nbUrl, film_key: null, meta: null, meta_status: 'extracting',
        name_source: nbParsed.manualName ? 'manual' : 'auto',
      });
      return;
    }

    if (nbParsed.nbUrl && !nbParsed.magnet && this.isAdmin(uid)) {
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: '🤖 لینک NaughtyBlog رو گرفتم؛ مگنت تورنت رو هم <b>همراه همون پیام</b> بفرست تا دانلود و اتوماسیون با هم شروع بشن و پیش‌نمایش کامل توی پست‌ساز بیاد.',
      });
      return;
    }

    const [rawUrl, ...nameParts] = text.split('|');
    const cleanUrl = (rawUrl || '').trim();
    const customName = nameParts.join('|').trim();

    // 3. Handle Magnet link
    if (/^magnet:\?/i.test(cleanUrl)) {
      let title = customName || 'Torrent';
      if (!customName) {
        const dn = /[?&]dn=([^&]+)/i.exec(cleanUrl);
        if (dn) { try { title = decodeURIComponent(dn[1].replace(/\+/g, ' ')); } catch {} }
      }
      await this.createOptPanel({ uid, chat_id: chatId, kind: 'tr', url: cleanUrl, title, custom_name: customName });
      return;
    }

    // 4. Handle YouTube & X (Twitter) links
    const mediaSite = detectMediaSite(cleanUrl);
    if (mediaSite) {
      await this.createOptPanel({
        uid, chat_id: chatId, kind: mediaSite, url: cleanUrl,
        title: mediaSite === 'yt' ? '🎬 ویدیوی یوتیوب' : '🎬 ویدیوی ایکس (توییتر)',
        custom_name: customName,
      });
      return;
    }

    // 5. Direct stream playlist link (.m3u8 / .mpd) -> stream analysis
    if (/^https?:\/\/\S+$/i.test(cleanUrl) && /\.(m3u8|mpd)(\?|#|$)/i.test(cleanUrl)) {
      await this.startStreamProbe(uid, chatId, cleanUrl, customName);
      return;
    }

    // 6. Handle Direct HTTP(S) link
    if (/^https?:\/\/\S+$/i.test(cleanUrl)) {
      let title = customName || 'Direct Download';
      if (!customName) {
        try {
          const u = new URL(cleanUrl);
          title = decodeURIComponent(u.pathname.split('/').pop() || u.hostname);
        } catch {}
      }
      await this.createOptPanel({ uid, chat_id: chatId, kind: 'dl', url: cleanUrl, title, custom_name: customName });
      return;
    }

    await tg(this.env, 'sendMessage', {
      chat_id: chatId,
      text: '❓ لطفاً یک لینک مستقیم، لینک یوتیوب/ایکس، لینک مگنت، فایل .torrent یا هر فایلی (برای دریافت لینک مستقیم) ارسال کنید.',
    });
  }

  // ==================== Interactive Wait Inputs ====================
  async handleWaitInput(uid, chatId, msg, wait) {
    const text = (msg.text || '').trim();

    if (wait.action === 'stream_url') {
      const [rawS, ...nameS] = text.split('|');
      const sUrl = (rawS || '').trim();
      if (!/^https?:\/\/\S+$/i.test(sUrl)) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '📡 لینک معتبر بفرستید (با http شروع شود) یا /cancel بزنید.' });
        return true;
      }
      this.setKV(`wait:${uid}`, '');
      await this.startStreamProbe(uid, chatId, sUrl, nameS.join('|').trim());
      return true;
    }

    if (wait.action === 'opt_name') {
      const pending = this.getPending(wait.pid);
      if (!pending) {
        this.setKV(`wait:${uid}`, '');
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '⏳ پنل گزینه‌ها منقضی شده، لینک را دوباره بفرستید.' });
        return true;
      }
      if (!text) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '✏️ اسم فیلم را به‌صورت متن بفرستید (یا /cancel):' });
        return true;
      }
      const normalized = normalizeManualFilename(text);
      pending.custom_name = normalized.name;
      pending.name_source = 'manual';
      pending.name_truncated = normalized.truncated;
      this.savePending(pending);
      this.setKV(`wait:${uid}`, '');
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: `✅ اسم نهایی فایل تنظیم شد:\n<code>${escHtml(pending.custom_name)}</code>` +
          (normalized.truncated ? '\n⚠️ اسم طولانی بود و کوتاه شد.' : ''),
      });
      await this.resendOptPanel(pending);
      return true;
    }

    if (wait.action === 'opt_cover') {
      const pending = this.getPending(wait.pid);
      if (!pending) {
        this.setKV(`wait:${uid}`, '');
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '⏳ پنل گزینه‌ها منقضی شده، لینک را دوباره بفرستید.' });
        return true;
      }
      let fileId = '';
      if (msg.photo && msg.photo.length) fileId = msg.photo[msg.photo.length - 1].file_id;
      else if (msg.document && (/^image\//i.test(msg.document.mime_type || '') || /\.(jpe?g|png|webp)$/i.test(msg.document.file_name || ''))) {
        fileId = msg.document.file_id;
      }
      if (!fileId) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '🖼️ لطفاً عکس کاور را بفرستید (عکس یا فایل تصویری)، یا /cancel بزنید.' });
        return true;
      }
      pending.cover_file_id = fileId;
      pending.cover_mode = 'manual';
      this.savePending(pending);
      this.setKV(`wait:${uid}`, '');
      await tg(this.env, 'sendMessage', { chat_id: chatId, text: '✅ کاور فیلم تنظیم شد 🖼️' });
      await this.resendOptPanel(pending);
      return true;
    }

    if (wait.action === 'rename_post' && text) {
      this.setKV(`wait:${uid}`, '');
      const r = await tg(this.env, 'editMessageCaption', {
        chat_id: wait.chat_id, message_id: wait.msg_id, parse_mode: 'HTML',
        caption: `🎬 <b>${escHtml(text)}</b>`,
        reply_markup: { inline_keyboard: [[{ text: '✏️ تغییر کپشن', callback_data: 'rename_post', style: 'primary' }]] },
      });
      await tg(this.env, 'sendMessage', { chat_id: chatId, text: r.ok ? '✅ کپشن با موفقیت تغییر کرد.' : '❌ خطا در تغییر کپشن.' });
      return true;
    }

    if (wait.action === 'set_link_hours' && text) {
      const h = Number(text);
      if (!Number.isInteger(h) || h < 0 || h > 8760) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ لطفاً یک عدد صحیح بین 0 تا 8760 وارد کنید (0 = دائمی، هرگز حذف نشود):' });
        return true;
      }
      this.setKV(`wait:${uid}`, '');
      this.cfg.link_hours = h;
      this.setJSON('cfg', this.cfg);
      await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: h === 0 ? '✅ زمان حذف خودکار روی <b>دائمی (۰)</b> تنظیم شد. لینک‌های جدید هرگز حذف نمی‌شوند.' : `✅ اعتبار لینک‌های جدید روی <b>${h} ساعت</b> تنظیم شد.`,
        parse_mode: 'HTML',
      });
      await this.sendAdminPanel(chatId);
      return true;
    }

    if (wait.action === 'upload_cookies') {
      let cookieText = '';
      if (msg.document) {
        const gf = await tg(this.env, 'getFile', { file_id: msg.document.file_id });
        if (gf.ok && gf.result.file_path) {
          const rf = await fetch(`https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${gf.result.file_path}`);
          if (rf.ok) cookieText = await rf.text();
        }
      } else if (text) {
        cookieText = text;
      }
      const parsed = parseCookies(cookieText);
      if (!parsed.size) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ کوکی معتبری پیدا نشد. فایل cookies.txt (فرمت Netscape) بفرستید یا /cancel بزنید.' });
        return true;
      }
      const merged = parseCookies(this.kv.cookies || '');
      for (const [k, v] of parsed) merged.set(k, v);
      this.setKV('cookies', '# Netscape HTTP Cookie File\n' + [...merged.values()].join('\n') + '\n');
      this.setKV(`wait:${uid}`, '');
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: `✅ <b>کوکی‌ها با موفقیت ذخیره شدند!</b>\n🍪 ${escHtml(cookieSummary(this.kv.cookies))}`,
      });
      await this.sendAdminPanel(chatId);
      return true;
    }

    if (['add_user', 'del_user', 'add_admin', 'del_admin'].includes(wait.action) && text) {
      const targetId = text.replace(/\s+/g, '');
      if (!/^\d{5,15}$/.test(targetId)) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ آیدی عددی نامعتبر است. فقط عدد بفرستید (یا /cancel):' });
        return true;
      }
      this.setKV(`wait:${uid}`, '');
      if (wait.action === 'add_user') {
        this.users.add(targetId);
        this.setJSON('users', [...this.users]);
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: `✅ کاربر ${targetId} به لیست مجاز اضافه شد.` });
      } else if (wait.action === 'del_user') {
        this.users.delete(targetId);
        this.setJSON('users', [...this.users]);
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: `🗑 کاربر ${targetId} از لیست مجاز حذف شد.` });
      } else if (wait.action === 'add_admin') {
        this.admins.add(targetId);
        this.setJSON('admins', [...this.admins]);
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: `👑 کاربر ${targetId} به لیست ادمین‌ها اضافه شد.` });
      } else if (wait.action === 'del_admin') {
        if (this.isSuperAdmin(targetId)) {
          await tg(this.env, 'sendMessage', { chat_id: chatId, text: '⛔ ادمین اصلی قابل حذف نیست.' });
        } else {
          this.admins.delete(targetId);
          this.setJSON('admins', [...this.admins]);
          await tg(this.env, 'sendMessage', { chat_id: chatId, text: `🗑 ادمین ${targetId} حذف شد.` });
        }
      }
      await this.sendUsersPanel(chatId);
      return true;
    }

    return false;
  }

  // ==================== Per-Link Options Panel ====================
  savePending(p) { this.setJSON(`opt:${p.id}`, p); }
  getPending(id) {
    const p = this.getJSON(`opt:${id}`, null);
    if (!p) return null;
    if (Date.now() - (p.created || 0) > OPT_TTL) { this.delKV(`opt:${id}`); return null; }
    return p;
  }
  dropPending(id) { this.delKV(`opt:${id}`); }
  cleanupPending() {
    const now = Date.now();
    for (const k of Object.keys(this.kv)) {
      if (!k.startsWith('opt:')) continue;
      const p = this.getJSON(k, null);
      if (!p || now - (p.created || 0) > OPT_TTL) this.delKV(k);
    }
  }

  optPanelText(p) {
    const kindLabel = { dl: '🌐 لینک مستقیم', tr: '🧲 تورنت', yt: '🎬 یوتیوب', tw: '🎬 ایکس (توییتر)', st: '📡 استریم' }[p.kind] || '🎬 فیلم';
    let nbLine = '';
    if (p.nb_url) {
      if (p.meta_status === 'extracting') {
        nbLine = p.name_source === 'manual'
          ? '🔎 <b>NaughtyBlog:</b> در حال خواندن اطلاعات فیلم از مسیر رانر… معمولاً حدود نیم دقیقه (اگر صف رانر شلوغ باشد بیشتر)؛ می‌توانی همین حالا دانلود را شروع کنی و اسم دستی تو برنده می‌ماند.\n'
          : '🔎 <b>NaughtyBlog:</b> در حال خواندن اطلاعات فیلم از مسیر رانر… معمولاً حدود نیم دقیقه (اگر صف رانر شلوغ باشد بیشتر)؛ می‌توانی همین حالا دانلود را شروع کنی — شروع شد؛ اسم خودکار وقتی اطلاعات رسید روی فایل می‌نشیند.\n';
      } else if (p.meta_status === 'failed') {
        nbLine = `⚠️ <b>NaughtyBlog:</b> استخراج اطلاعات ناموفق بود${p.meta_error ? ` (<code>${escHtml(p.meta_error)}</code>)` : ''}؛ اسم پیش‌فرض می‌ماند و دانلود مگنت بدون اسم خودکار ادامه پیدا می‌کند؛ لینک NaughtyBlog برای پیش‌نمایش نگه داشته می‌شود.\n`;
      } else if (p.meta_status === 'ok') {
        const m = p.meta || {};
        const bits = [m.studio, m.series].filter(Boolean).join(' • ');
        nbLine = `✅ <b>NaughtyBlog:</b> اطلاعات فیلم گرفته شد${bits ? ` — ${escHtml(bits)}` : ''}${m.date ? ` — ${escHtml(m.date)}` : ''}\n`;
        if (Array.isArray(m.missing) && m.missing.length) {
          nbLine += `⚠️ فیلدهای پیدا‌نشده در NaughtyBlog: <code>${escHtml(m.missing.join('، '))}</code>\n`;
        }
      }
      if (p.name_truncated) {
        nbLine += `⚠️ اسم طولانی بود و کوتاه شد؛ اسم نهایی فایل: <code>${escHtml(p.custom_name)}</code>\n`;
      }
      if (p.name_source === 'manual' && p.custom_name) {
        nbLine += '✏️ اسم دستی تو روی اسم خودکار NaughtyBlog اولویت دارد.\n';
      }
      nbLine += this.dupPanelLine(p);
    }
    if (!p.nb_url && p.name_truncated && p.custom_name) {
      nbLine += `⚠️ اسم طولانی بود و کوتاه شد؛ اسم نهایی فایل: <code>${escHtml(p.custom_name)}</code>\n`;
    }
    return (
      `🎛️ <b>گزینه‌های دانلود</b> — ${kindLabel}\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `🎬 <b>${escHtml(p.title || 'فیلم')}</b>\n` +
      (p.kind === 'st' && p.stream ? `📡 <b>کیفیت انتخابی:</b> ${escHtml(p.stream.label || '')} — ${escHtml(p.stream.size_txt || '')}\n` : '') +
      `\n` +
      `✏️ <b>اسم فیلم:</b> ${p.custom_name ? `<code>${escHtml(p.custom_name)}</code>` : '<i>پیش‌فرض</i>'}\n` +
      nbLine +
      `🖼️ <b>کاور فیلم:</b> ${p.cover_mode === 'auto' ? '😈 جانفدا (اتومات)' : p.cover_file_id ? '✅ دستی تنظیم شده' : '<i>خودکار از فیلم</i>'}\n` +
      `🎙️ <b>زیرنویس فارسی خودکار:</b> ${p.subtitle ? '🟢 روشن' : '🔴 خاموش'}\n` +
      `🎬 <b>اینترو جانفدا:</b> ${p.intro === false ? '🔴 خاموش' : '🟢 روشن'}\n` +
      `🏁 <b>اوترو جانفدا:</b> ${p.outro === false ? '🔴 خاموش' : '🟢 روشن'}\n` +
      `💧 <b>واترمارک روی فیلم:</b> ${p.watermark === false ? '🔴 خاموش' : '🟢 روشن — ' + ({ tl: 'بالا چپ', tr: 'بالا راست', bl: 'پایین چپ', br: 'پایین راست' }[p.wm_pos] || 'بالا چپ')}\n\n` +
      `📦 خروجی: تامبنیل ۳۰تایی 🖼️ + تیزر ۳۰ ثانیه‌ای 🎞️ + فیلم 🎬\n` +
      `👇 گزینه‌ها را تنظیم کنید و بعد شروع را بزنید:`
    );
  }

  optPanelKeyboard(p) {
    const dupWarn = this.dupWarning(p) && !p.dup_confirmed;
    const rows = [
      dupWarn
        ? [{ text: '⚠️ با این حال ادامه بده', callback_data: `opt:${p.id}:dupgo`, style: 'danger' }]
        : [{ text: '🚀 شروع دانلود', callback_data: `opt:${p.id}:start`, style: 'success' }],
      [{ text: '✏️ نام فیلم', callback_data: `opt:${p.id}:name`, style: 'primary' }],
      [
        { text: '😈 کاور اتومات جانفدا', callback_data: `opt:${p.id}:coverauto`, style: p.cover_mode === 'auto' ? 'success' : 'primary' },
        { text: '🖼️ کاور دستی', callback_data: `opt:${p.id}:cover`, style: 'primary' },
      ],
      [{
        text: `🎙️ زیرنویس فارسی خودکار: ${p.subtitle ? '🟢 روشن' : '🔴 خاموش'}`,
        callback_data: `opt:${p.id}:sub`,
        style: p.subtitle ? 'success' : 'danger',
      }],
      [
        {
          text: `🎬 اینترو: ${p.intro === false ? '🔴 خاموش' : '🟢 روشن'}`,
          callback_data: `opt:${p.id}:intro`,
          style: p.intro === false ? 'danger' : 'success',
        },
        {
          text: `🏁 اوترو: ${p.outro === false ? '🔴 خاموش' : '🟢 روشن'}`,
          callback_data: `opt:${p.id}:outro`,
          style: p.outro === false ? 'danger' : 'success',
        },
      ],
      [
        {
          text: `💧 واترمارک: ${p.watermark === false ? '🔴 خاموش' : '🟢 روشن'}`,
          callback_data: `opt:${p.id}:wm`,
          style: p.watermark === false ? 'danger' : 'success',
        },
        { text: '⚙️ تنظیمات واترمارک', callback_data: `opt:${p.id}:wmset`, style: 'primary' },
      ],
    ];
    if (p.kind === 'dl') {
      rows.push([{ text: '📡 این لینک صفحه استریم است (آنالیز کن)', callback_data: `opt:${p.id}:stream`, style: 'primary' }]);
    }
    if (p.cover_file_id || p.cover_mode === 'auto') {
      rows.push([{ text: '🗑️ حذف کاور', callback_data: `opt:${p.id}:coverdel`, style: 'danger' }]);
    }
    if (p.nb_url && p.meta_status === 'failed') {
      rows.push([{ text: '🔁 تلاش دوباره خواندن NaughtyBlog', callback_data: `opt:${p.id}:nbretry`, style: 'primary' }]);
    }
    if (p.nb_url) {
      rows.push([{ text: '📋 وضعیت صف دانلود', callback_data: 'dlqueue', style: 'primary' }]);
    }
    rows.push([{ text: '❌ لغو', callback_data: `opt:${p.id}:cancel`, style: 'danger' }]);
    return { inline_keyboard: rows };
  }

  async createOptPanel({ id = '', uid, chat_id, kind, url = '', torrent_file_id = '', title = '', custom_name = '', stream = null,
    nb_url = '', film_key = null, meta = null, meta_status = '', meta_error = '', name_source = '', name_truncated = false, nb_pid = '',
    dup_status = '', dup_error = '', dup_confirmed = false, dup_film_key = '' }) {
    this.cleanupPending();
    const p = {
      id: id || randomHex(5), uid: String(uid), chat_id, msg_id: 0, kind, url, torrent_file_id,
      title: String(title || 'فیلم').slice(0, 180),
      custom_name: String(custom_name || '').slice(0, 220),
      cover_file_id: '', cover_mode: 'auto', subtitle: false, intro: true, outro: true, watermark: true, wm_pos: 'tl', stream, created: Date.now(),
      nb_url: nb_url || '', film_key: film_key || null, meta: meta || null,
      meta_status: meta_status || '', meta_error: meta_error || '',
      name_source: name_source || (custom_name ? 'manual' : 'auto'),
      name_truncated: !!name_truncated, nb_pid: nb_pid || '',
      dup_status: dup_status || '', dup_error: dup_error || '',
      dup_confirmed: !!dup_confirmed, dup_film_key: dup_film_key || '',
      dup_resume_start: false,
    };
    if (p.nb_url && !p.nb_pid) p.nb_pid = p.id;
    const sent = await tg(this.env, 'sendMessage', {
      chat_id, parse_mode: 'HTML', text: this.optPanelText(p), reply_markup: this.optPanelKeyboard(p),
    });
    if (sent.ok && sent.result) p.msg_id = sent.result.message_id;
    this.savePending(p);
    // Phase 3: film_key already known (successor panel) -> duplicate
    // check right away, warning lands on this panel before Start.
    if (p.nb_url && p.film_key && !p.dup_confirmed && p.dup_film_key !== p.film_key) {
      try {
        this.state.waitUntil(this.checkDuplicatePanel(p.id)
          .catch((e) => console.error('dup check', e)));
      } catch {}
    }
    return p;
  }

  async editOptPanel(p) {
    if (!p.msg_id) return;
    await tg(this.env, 'editMessageText', {
      chat_id: p.chat_id, message_id: p.msg_id, parse_mode: 'HTML',
      text: this.optPanelText(p), reply_markup: this.optPanelKeyboard(p),
    });
  }

  async editWmSettings(p) {
    if (!p.msg_id) return;
    const pos = p.wm_pos || 'tl';
    const btn = (label, code) => ({
      text: (p.watermark !== false && pos === code ? '✅ ' : '') + label,
      callback_data: `opt:${p.id}:wm_${code}`,
      style: p.watermark !== false && pos === code ? 'success' : 'primary',
    });
    await tg(this.env, 'editMessageText', {
      chat_id: p.chat_id, message_id: p.msg_id, parse_mode: 'HTML',
      text: '⚙️ <b>تنظیمات واترمارک جانفدا</b>\n\n💧 جای واترمارک روی فیلم را انتخاب کنید:',
      reply_markup: { inline_keyboard: [
        [btn('↖️ بالا چپ', 'tl'), btn('↗️ بالا راست', 'tr')],
        [btn('↙️ پایین چپ', 'bl'), btn('↘️ پایین راست', 'br')],
        [{ text: '🗑️ حذف واترمارک', callback_data: `opt:${p.id}:wm_del`, style: 'danger' }],
        [{ text: '⬅️ برگشت', callback_data: `opt:${p.id}:wm_back`, style: 'primary' }],
      ] },
    });
  }

  async resendOptPanel(p) {
    const sent = await tg(this.env, 'sendMessage', {
      chat_id: p.chat_id, parse_mode: 'HTML',
      text: this.optPanelText(p), reply_markup: this.optPanelKeyboard(p),
    });
    if (sent.ok && sent.result) { p.msg_id = sent.result.message_id; this.savePending(p); }
  }

  // ==================== Phase 3: duplicate warning ====================
  // Exact film_key only (never title guessing): ask the post-maker
  // POST /internal/film-status {film_key} -> {status:
  // 'published'|'queued'|'none'}. published/queued blocks Start
  // until Carter taps «⚠️ با این حال ادامه بده». Any endpoint
  // failure is diagnostic-only and never locks the download. A film
  // with the same film_key already active/queued in THIS downloader
  // (or in its automation) warns the same way.
  dupWarning(p) {
    return !!(p && ['published', 'queued', 'local'].includes(p.dup_status));
  }

  dupPanelLine(p) {
    if (!p || !p.nb_url) return '';
    if (p.dup_status === 'published') {
      return p.dup_confirmed
        ? '⚠️ <b>تکراری:</b> این فیلم قبلاً منتشر شده و خودت گفتی با این حال ادامه بده.\n'
        : '⚠️⚠️ <b>هشدار تکراری: این فیلم قبلاً منتشر شده!</b> دانلود بدون تأیید تو شروع نمی‌شه؛ اگه بازم می‌خوایش «⚠️ با این حال ادامه بده» رو بزن، وگرنه لغو کن.\n';
    }
    if (p.dup_status === 'queued') {
      return p.dup_confirmed
        ? '⚠️ <b>تکراری:</b> این فیلم توی صف انتشار/پیش‌نمایش پست‌سازه و خودت گفتی با این حال ادامه بده.\n'
        : '⚠️⚠️ <b>هشدار تکراری: این فیلم الان توی صف انتشار/پیش‌نمایش پست‌سازه!</b> دانلود بدون تأیید تو شروع نمی‌شه؛ اگه بازم می‌خوایش «⚠️ با این حال ادامه بده» رو بزن، وگرنه لغو کن.\n';
    }
    if (p.dup_status === 'local') {
      return p.dup_confirmed
        ? '⚠️ <b>تکراری:</b> همین فیلم توی دانلودر در حال آماده‌شدن/صف بود و خودت گفتی با این حال ادامه بده.\n'
        : '⚠️⚠️ <b>هشدار تکراری: همین فیلم الان توی دانلودر در حال دانلود یا توی صفه!</b> دانلود دوم بدون تأیید تو شروع نمی‌شه؛ اگه بازم می‌خوایش «⚠️ با این حال ادامه بده» رو بزن، وگرنه لغو کن.\n';
    }
    if (p.dup_status === 'checking') {
      return '🔎 در حال بررسی تکراری بودن فیلم…\n';
    }
    if (p.dup_status === 'error') {
      return `ℹ️ بررسی تکراری بودن ممکن نشد${p.dup_error ? ` (<code>${escHtml(String(p.dup_error).slice(0, 160))}</code>)` : ''}؛ دانلود قفل نشد و عادی ادامه پیدا می‌کنه.\n`;
    }
    if (p.dup_status === 'none') {
      return '✅ بررسی تکراری: این فیلم قبلاً منتشر نشده و توی صف انتشار هم نیست.\n';
    }
    return '';
  }

  // Same exact film_key already moving through this downloader?
  localDupFilm(filmKey) {
    if (!filmKey) return null;
    for (const j of this.jobs.values()) {
      if (j.film_key === filmKey && (ACTIVE.includes(j.status) || j.status === 'queued')) {
        return { title: j.title || 'فیلم', status: j.status };
      }
    }
    for (const k of Object.keys(this.kv)) {
      if (!k.startsWith('auto:')) continue;
      const rec = this.getJSON(k, null);
      if (rec && rec.film_key === filmKey &&
          (rec.status === 'pending' || rec.status === 'running')) {
        return { title: rec.title || 'فیلم', status: rec.status };
      }
    }
    return null;
  }

  async filmStatus(filmKey) {
    if (!this.env.AUTO_KEY) throw new Error('AUTO_KEY روی ورکر دانلودر تنظیم نشده است.');
    const res = await this.internalCall(
      this.env.POST_BOT,
      this.env.POST_BOT_URL || 'https://janfada-post-bot.r-danger7.workers.dev',
      '/internal/film-status',
      { film_key: filmKey },
      { timeoutMs: 8000 });
    const status = String((res && res.status) || '');
    if (!['published', 'queued', 'none', 'waiting_magnet'].includes(status)) {
      throw new Error(`پاسخ وضعیت فیلم نامعتبر بود (${status || 'خالی'})`);
    }
    return status;
  }

  // Run the duplicate check for an open panel and render the result
  // on it. Never throws; endpoint failure -> dup_status 'error'.
  async checkDuplicatePanel(pid, { force = false } = {}) {
    let p = this.getPending(pid);
    if (!p || !p.nb_url || !p.film_key || p.dup_confirmed) return p;
    if (!force && p.dup_film_key === p.film_key &&
        ['published', 'queued', 'local', 'none'].includes(p.dup_status)) return p;
    const filmKey = p.film_key;
    p.dup_status = 'checking';
    this.savePending(p);
    let status = '';
    let error = '';
    try {
      status = await this.filmStatus(filmKey);
    } catch (e) {
      error = String((e && e.message) || e).slice(0, 300);
    }
    // Panel may have been started/cancelled while checking: the
    // Start gate re-checks synchronously, so just drop the result.
    p = this.getPending(pid);
    if (!p || p.film_key !== filmKey || p.dup_confirmed) return p;
    if (status === 'waiting_magnet') {
      // Phase 4: the film sits in the publish queue waiting for THIS
      // magnet — that is the intended path, not a duplicate.
      p.dup_status = 'none';
      p.dup_error = '';
    } else if (status === 'published' || status === 'queued') {
      p.dup_status = status;
      p.dup_error = '';
    } else if (this.localDupFilm(filmKey)) {
      p.dup_status = 'local';
      p.dup_error = error;
    } else if (error) {
      p.dup_status = 'error';
      p.dup_error = error;
    } else {
      p.dup_status = 'none';
      p.dup_error = '';
    }
    p.dup_film_key = filmKey;
    this.savePending(p);
    await this.editOptPanel(p).catch(() => {});
    return p;
  }

  // Synchronous gate at the Start tap. Returns {blocked:true} only
  // for a confirmed duplicate (published/queued/local) that Carter
  // has not confirmed. If film_key is not known yet, one extract
  // call fetches it (pending answers carry film_key immediately);
  // any failure there is diagnostic-only and the download proceeds.
  async ensureDupGate(p) {
    if (!p || !p.nb_url || p.dup_confirmed) return { blocked: false };
    if (this.dupWarning(p)) return { blocked: true };
    if (p.film_key && p.dup_film_key === p.film_key &&
        ['none', 'error'].includes(p.dup_status)) return { blocked: false };
    if (!p.film_key) {
      try {
        if (!this.env.AUTO_KEY) throw new Error('AUTO_KEY روی ورکر دانلودر تنظیم نشده است.');
        const res = await this.internalCall(
          this.env.POST_BOT,
          this.env.POST_BOT_URL || 'https://janfada-post-bot.r-danger7.workers.dev',
          '/internal/extract',
          { nb_url: p.nb_url, retry: false },
          { timeoutMs: 20000 });
        const fresh = this.getPending(p.id);
        if (!fresh) return { blocked: true, cancelled: true };
        if (res.film_key) fresh.film_key = res.film_key;
        if (res.meta) {
          fresh.meta = JSON.parse(JSON.stringify(res.meta));
          fresh.meta_status = 'ok';
          fresh.meta_error = '';
          if (fresh.name_source !== 'manual' && res.meta.filename) {
            const sn = sanitizeAutoFilename(res.meta.filename);
            fresh.custom_name = sn.name;
            fresh.name_truncated = sn.truncated;
          }
          if (fresh.name_source !== 'manual' && res.meta.title) {
            fresh.title = String(res.meta.title).slice(0, 180);
          }
        }
        this.savePending(fresh);
        Object.assign(p, fresh);
      } catch (e) {
        const fresh = this.getPending(p.id);
        if (!fresh) return { blocked: true, cancelled: true };
        fresh.dup_status = 'error';
        fresh.dup_error = 'film_key برای بررسی تکراری گرفته نشد: ' +
          String((e && e.message) || e).slice(0, 200);
        this.savePending(fresh);
        Object.assign(p, fresh);
        return { blocked: false };
      }
    }
    if (!p.film_key) {
      const fresh = this.getPending(p.id);
      if (!fresh) return { blocked: true, cancelled: true };
      fresh.dup_status = 'error';
      fresh.dup_error = 'film_key برای بررسی تکراری معلوم نشد';
      this.savePending(fresh);
      Object.assign(p, fresh);
      return { blocked: false };
    }
    const checked = await this.checkDuplicatePanel(p.id, { force: true });
    if (!checked || !this.getPending(p.id)) return { blocked: true, cancelled: true };
    Object.assign(p, checked);
    return { blocked: this.dupWarning(p) && !p.dup_confirmed };
  }

  // Phase 4 brain intake: Janfada Post hands Carter's magnet/direct
  // link for a waiting-magnet film here (AUTO_KEY). Same options
  // panel defaults (intro/outro/watermark on), started immediately
  // into the existing sequential NB download queue; progress lands
  // in Carter's downloader chat. Admin-only semantics preserved.
  recoveryItems(){return Object.keys(this.kv).filter(k=>k.startsWith('auto:')).map(k=>this.getJSON(k,null)).filter(Boolean)}
  linkPending(r){return !!(r&&r.outputs?.video_msg_id&&r.outputs.screenshot_msg_id&&r.outputs.teaser_msg_id&&!r.outputs.direct_url&&['error','awaiting_outputs','retrying'].includes(r.status))}
  recoveryRows(){return this.recoveryItems().filter(r=>this.linkPending(r)&&String(r.chatId)===String(this.env.ADMIN_ID)).sort((a,b)=>b.updated-a.updated).slice(0,8).map(r=>[{text:'🔗 '+String(r.title||r.jobId).slice(0,34),callback_data:'out:'+r.jobId+':direct'},{text:'❌ لغو',callback_data:'stoplink:'+r.jobId}])}
  rssBusy(k,n,h){
    const same=j=>j&&(j.film_key===k||(n&&n===j.nb_url)||(h&&String(j.url||j.job_spec?.url||'').toLowerCase().includes('btih:'+h)));
    for(const j of this.jobs.values())if(same(j)||j.fix_for&&same(this.loadAuto(j.fix_for))||j.retry_for&&same(this.loadAuto(j.retry_for)))return true;
    return this.recoveryItems().some(r=>same(r)&&r.status!=='cancelled'&&(this.linkPending(r)||r.fix||['pending','running','done','awaiting_outputs','retrying'].includes(r.status)))
  }
  async stopLink(cq,id){
    const answer=text=>tg(this.env,'answerCallbackQuery',{callback_query_id:cq.id,text,show_alert:true});
    if(!this.isAdmin(String(cq.from.id)))return answer('فقط مدیر');
    const r=this.loadAuto(id);
    if(!this.linkPending(r)||String(r.chatId)!==String(cq.message.chat.id))return answer('این کار دیگر در انتظار لینک نیست.');
    if([...this.jobs.values()].some(j=>j.id===id||j.retry_for===id||j.fix_for===id)||this.linkLocks?.has(id))return answer('پردازش فعال است. ابتدا لغو روی پیام پیشرفت را بزن و بعد لغو لینک را بزن.');
    r.status='cancelled';r.fix=null;r.fix_queue=[];r.retry_job_id='';r.error='لغو توسط مدیر';this.saveAuto(r);
    return answer('لغو شد. سه خروجی حفظ شد. دریافت مگنت فوری را در جانفدا پست بزن.');
  }

  async handleInternalIntake(request) {
    if (!this.env.AUTO_KEY
        || request.headers.get('x-auto-key') !== this.env.AUTO_KEY) {
      return json({ ok: false, error: 'forbidden' }, 403);
    }
    const body = await request.json().catch(() => ({}));
    const uid = String(body.user_id || '');
    if (!this.isAdmin(uid)) return json({ ok: false, error: 'not_admin' }, 403);
    const nbUrl = String(body.nb_url || '');
    const magnet = String(body.magnet || '');
    if(body.rss_guard&&this.rssBusy(body.film_key,nbUrl,body.rss_guard))return json({ok:false,error:'rss_busy'},409);
    const direct = String(body.direct_url || '');
    const torrentFileId = String(body.torrent_file_id || '');
    const filmKey = /^[A-Za-z0-9_-]{1,64}$/.test(String(body.film_key || ''))
      ? String(body.film_key) : '';
    // Manual posts have no NaughtyBlog url (nb_url=''); their stable
    // film_key is the identity and the merge key for the 4 links.
    const hasIdentity = /naughtyblog\./i.test(nbUrl) || !!filmKey;
    const hasSource = /^magnet:\?/i.test(magnet)
      || (!magnet && isIntakeMediaUrl(direct))
      || (!magnet && !direct && /^[A-Za-z0-9_-]{10,200}$/.test(torrentFileId));
    if (!hasIdentity || !hasSource) {
      return json({ ok: false, error: 'bad_intake' }, 400);
    }
    const chatId = Number(this.env.ADMIN_ID || uid);
    const pid = randomHex(5);
    // Carter 2026-12-19: Janfada Post already extracted this film and
    // derived the auto filename — apply it immediately and do NOT
    // re-run NaughtyBlog extraction in the downloader for this job.
    const preFilename = String(body.filename || '').trim();
    const preMeta = (body.metadata && typeof body.metadata === 'object')
      ? body.metadata : null;
    if (!preFilename && nbUrl) {
      this.state.waitUntil(this.extractNbMeta(pid, nbUrl)
        .catch((e) => console.error('brain intake extract', e)));
    }
    const p = await this.createOptPanel({
      id: pid, uid, chat_id: chatId,
      kind: (magnet || torrentFileId) ? 'tr' : 'dl', url: magnet || direct,
      torrent_file_id: torrentFileId,
      title: String(body.title || '').slice(0, 180)
        || magnetTitle(magnet, ''),
      custom_name: preFilename
        ? sanitizeAutoFilename(preFilename).name : '',
      nb_url: nbUrl,
      film_key: filmKey || null,
      meta: preMeta, meta_status: (preFilename || !nbUrl) ? 'ok' : 'extracting',
      name_source: 'auto',
    });
    const gate = await this.ensureDupGate(p);
    if (gate.blocked) {
      return json({ ok: false, error: 'duplicate_gate',
        dup_status: (this.getPending(pid) || {}).dup_status || '' }, 409);
    }
    const ready = this.getPending(pid) || p;
    const job = await this.startFromPanel(ready, uid, chatId, ready.msg_id);
    return json({
      ok: true, job_id: job?.id || '',
      queue_position: job ? this.queuePosition(job) : 0,
    });
  }

  // ph-notify-bot automation: Pornhub page URL -> stream probe ->
  // auto-pick 720p on probe_done -> download job. Same panel defaults
  // (intro/outro/watermark on) and automation chain as brain intake.
  async handleInternalStreamIntake(request) {
    const presentedKey = request.headers.get('x-auto-key');
    if (!presentedKey
        || (presentedKey !== this.env.AUTO_KEY && presentedKey !== this.env.PH_KEY)) {
      return json({ ok: false, error: 'forbidden' }, 403);
    }
    const body = await request.json().catch(() => ({}));
    const uid = String(body.user_id || '');
    if (!this.isAdmin(uid)) return json({ ok: false, error: 'not_admin' }, 403);
    const streamUrl = String(body.stream_url || '');
    const filmKey = /^[A-Za-z0-9_-]{1,64}$/.test(String(body.film_key || ''))
      ? String(body.film_key) : '';
    if (!filmKey || !/^https:\/\//i.test(streamUrl)) {
      return json({ ok: false, error: 'bad_stream_intake' }, 400);
    }
    const chatId = Number(this.env.ADMIN_ID || uid);
    const filename = String(body.filename || '').trim();
    await this.startStreamProbe(uid, chatId, streamUrl,
      filename ? sanitizeAutoFilename(filename).name : '', 0, {
        film_key: filmKey,
        meta: (body.metadata && typeof body.metadata === 'object') ? body.metadata : null,
        meta_status: 'ok',
        name_source: 'auto',
        auto_quality: String(body.auto_quality || '720p'),
        auto_title: String(body.title || '').slice(0, 180),
        auto_uid: uid,
      });
    return json({ ok: true, probe_started: true, film_key: filmKey });
  }

  async handleOptCallback(cq, uid, chatId, msgId, data) {
    const [, pid, action] = data.split(':');
    const p = this.getPending(pid);
    if (!p) {
      return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⏳ این پنل منقضی شده، لینک را دوباره بفرستید.', show_alert: true });
    }
    if (!this.isAdmin(uid) && String(p.uid) !== String(uid)) {
      return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ این پنل مال شما نیست.', show_alert: true });
    }
    p.chat_id = chatId;
    p.msg_id = msgId;

    if (action === 'cancel') {
      this.dropPending(pid);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '❌ لغو شد' });
      await tg(this.env, 'editMessageText', { chat_id: chatId, message_id: msgId, text: '❌ دانلود لغو شد.' });
      return;
    }
    if (action === 'nbretry' && p.nb_url) {
      p.meta_status = 'extracting'; p.meta_error = '';
      if (!p.nb_pid) p.nb_pid = p.id;
      this.savePending(p);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🔁 دوباره می‌خونمش…' });
      await this.editOptPanel(p);
      this.state.waitUntil(this.extractNbMeta(p.nb_pid, p.nb_url, true)
        .catch((e) => console.error('nb extract retry', e)));
      return;
    }
    if (action === 'name') {
      this.savePending(p);
      this.setJSON(`wait:${uid}`, { action: 'opt_name', pid });
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✏️ اسم فیلم را بفرستید' });
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: '✏️ <b>اسم دلخواه فیلم را بفرستید</b> (بدون پسوند هم می‌شود):\n<i>خودم به قالب جانفدا درش میارم: <code>@Janfadaxxx اسم فیلم.mp4</code> و اسم نهایی کامل روی پنل نشون داده می‌شه. برای لغو /cancel بزنید.</i>',
      });
      return;
    }
    if (action === 'cover') {
      this.savePending(p);
      this.setJSON(`wait:${uid}`, { action: 'opt_cover', pid });
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🖼️ عکس کاور را بفرستید' });
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: '🖼️ <b>عکس کاور فیلم را بفرستید</b> (بهتر است افقی ۱۶:۹ باشد):\n<i>برای لغو /cancel بزنید.</i>',
      });
      return;
    }
    if (action === 'coverauto') {
      p.cover_mode = 'auto';
      p.cover_file_id = '';
      this.savePending(p);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '😈 کاور اتومات جانفدا تنظیم شد' });
      await this.editOptPanel(p);
      return;
    }
    if (action === 'coverdel') {
      p.cover_file_id = '';
      p.cover_mode = '';
      this.savePending(p);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🗑️ کاور حذف شد' });
      await this.editOptPanel(p);
      return;
    }
    if (action === 'sub') {
      p.subtitle = !p.subtitle;
      this.savePending(p);
      await tg(this.env, 'answerCallbackQuery', {
        callback_query_id: cq.id,
        text: p.subtitle ? '🎙️ زیرنویس فارسی خودکار روشن شد 🟢' : '🎙️ زیرنویس فارسی خودکار خاموش شد 🔴',
      });
      await this.editOptPanel(p);
      return;
    }
    if (action === 'intro') {
      p.intro = p.intro === false ? true : false;
      this.savePending(p);
      await tg(this.env, 'answerCallbackQuery', {
        callback_query_id: cq.id,
        text: p.intro ? '🎬 اینترو جانفدا روشن شد 🟢' : '🎬 اینترو جانفدا خاموش شد 🔴',
      });
      await this.editOptPanel(p);
      return;
    }
    if (action === 'outro' || action === 'wm') {
      const key = action === 'outro' ? 'outro' : 'watermark';
      p[key] = p[key] === false ? true : false;
      this.savePending(p);
      await tg(this.env, 'answerCallbackQuery', {
        callback_query_id: cq.id,
        text: p[key] ? '🟢 روشن شد' : '🔴 خاموش شد',
      });
      await this.editOptPanel(p);
      return;
    }
    if (action === 'wmset') {
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
      await this.editWmSettings(p);
      return;
    }
    if (action.startsWith('wm_')) {
      const code = action.slice(3);
      if (code === 'back') {
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
        await this.editOptPanel(p);
        return;
      }
      if (code === 'del') {
        p.watermark = false;
        this.savePending(p);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🗑️ واترمارک حذف شد' });
        await this.editOptPanel(p);
        return;
      }
      if (['tl', 'tr', 'bl', 'br'].includes(code)) {
        p.watermark = true;
        p.wm_pos = code;
        this.savePending(p);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ جای واترمارک تنظیم شد' });
        await this.editWmSettings(p);
        return;
      }
    }
    if (action === 'stream') {
      this.dropPending(pid);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '📡 شروع آنالیز استریم...' });
      await this.startStreamProbe(uid, chatId, p.url, p.custom_name || '', msgId, nbFieldsFrom(p));
      return;
    }
    if (action === 'dupgo') {
      // Carter confirmed despite the duplicate warning. If the warning
      // interrupted a Start tap, continue straight into the download
      // with the options already chosen; otherwise back to the panel.
      p.dup_confirmed = true;
      const resume = !!p.dup_resume_start;
      p.dup_resume_start = false;
      this.savePending(p);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: resume ? '⚠️ باشه، با این حال شروع شد!' : '⚠️ باشه، ادامه بده؛ شروع دانلود فعال شد.' });
      if (resume) {
        await this.startFromPanel(p, uid, chatId, msgId);
      } else {
        await this.editOptPanel(p);
      }
      return;
    }
    if (action === 'start') {
      const wait = this.getJSON(`wait:${uid}`, null);
      if (wait && wait.pid === pid) {
        return tg(this.env, 'answerCallbackQuery', {
          callback_query_id: cq.id, show_alert: true,
          text: '✏️ اول اسم/کاور را بفرستید یا /cancel بزنید، بعد شروع دانلود را بزنید.',
        });
      }
      // Phase 3 duplicate gate: never start an NB film whose exact
      // film_key is already published / in the publish queue (or
      // already downloading here) without Carter's explicit confirm.
      // Endpoint failure does NOT lock the download (diagnostic only).
      const gate = await this.ensureDupGate(p);
      if (gate.cancelled) {
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '❌ لغو شده بود؛ دانلود شروع نشد.' });
        return;
      }
      if (gate.blocked) {
        const fresh = this.getPending(pid) || p;
        fresh.dup_resume_start = true;
        this.savePending(fresh);
        await tg(this.env, 'answerCallbackQuery', {
          callback_query_id: cq.id, show_alert: true,
          text: '⚠️ این فیلم تکراریه؛ هشدار روی پنل اومده. اگه بازم می‌خوای، «با این حال ادامه بده» رو بزن.',
        });
        await this.editOptPanel(fresh);
        return;
      }
      const ready = this.getPending(pid) || p;
      ready.chat_id = chatId;
      ready.msg_id = msgId;
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🚀 شروع شد!' });
      await this.startFromPanel(ready, uid, chatId, msgId);
      return;
    }
    await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'گزینه نامعتبر است.' });
  }

  // Start a download from the options panel (options exactly as set
  // on the panel). Extracted so the duplicate-warning confirm can
  // resume the interrupted Start tap with the same options.
  async startFromPanel(p, uid, chatId, msgId) {
      const pid = p.id;
      this.dropPending(pid);
      if (p.kind === 'yt' || p.kind === 'tw') {
        const probeId = 'p' + randomHex(5);
        const probe = {
          id: probeId, site: p.kind, url: p.url, custom_name: p.custom_name || '',
          cover_file_id: p.cover_file_id || '', cover_mode: p.cover_mode || '', subtitle: !!p.subtitle, intro: p.intro !== false, outro: p.outro !== false, watermark: p.watermark !== false, wm_pos: p.wm_pos || 'tl',
          ...nbFieldsFrom(p),
          chat_id: chatId, msg_id: msgId, created: Date.now(), options: [],
        };
        this.saveProbe(probe);
        await tg(this.env, 'editMessageText', {
          chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
          text: `🔎 <b>در حال بررسی لینک ${p.kind === 'yt' ? 'یوتیوب' : 'ایکس (توییتر)'} و استخراج کیفیت‌ها...</b>`,
        });
        const r = await this.dispatch({ id: probeId, kind: 'mprobe' });
        if (!r.ok) {
          this.dropProbe(probeId);
          await tg(this.env, 'editMessageText', {
            chat_id: chatId, message_id: msgId, text: `❌ خطا در ارسال به گیت‌هاب:\n${r.error}`,
          });
        }
        return;
      }
      const j = this.addJob({
        kind: p.kind, chat_id: chatId, msg_id: msgId, url: p.url || '',
        torrent_file_id: p.torrent_file_id || '', title: p.title || 'فیلم',
        custom_name: p.custom_name || '', cover_file_id: p.cover_file_id || '',
        ...nbFieldsFrom(p),
        opts: { subtitle: !!p.subtitle, cover_mode: p.cover_mode || '', intro: p.intro !== false, outro: p.outro !== false, watermark: p.watermark !== false, wm_pos: p.wm_pos || 'tl', stream: p.stream || null },
      });
      this.precreateAuto(j);
      await this.updateQueuedMsg(j);
      await this.tick();
      return j;
  }

  // ==================== Stream Analysis (sprobe) ====================
  async startStreamProbe(uid, chatId, url, customName = '', editMsgId = 0, nbFields = {}) {
    const text = '📡 <b>در حال آنالیز صفحه استریم...</b>\n🔎 مرورگر مخفی روی سرور گیت‌هاب صفحه را باز می‌کند و کیفیت‌ها و حجم‌ها را پیدا می‌کند.\n⏳ حدود ۱ تا ۲ دقیقه طول می‌کشد.';
    let msgId = editMsgId;
    if (msgId) {
      await tg(this.env, 'editMessageText', { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', text });
    } else {
      const sent = await tg(this.env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', text });
      msgId = sent.ok && sent.result ? sent.result.message_id : 0;
    }
    const probeId = 'p' + randomHex(5);
    this.saveProbe({
      id: probeId, site: 'st', url, custom_name: customName || '', title: '',
      ...nbFields,
      chat_id: chatId, msg_id: msgId, created: Date.now(), options: [],
    });
    const r = await this.dispatch({ id: probeId, kind: 'sprobe' });
    if (!r.ok) {
      this.dropProbe(probeId);
      await tg(this.env, 'editMessageText', { chat_id: chatId, message_id: msgId, text: `❌ خطا در ارسال به گیت‌هاب:\n${r.error}` });
    }
  }

  // Only known-size videos <= 20 MB are hidden (junk/previews); a button
  // reveals them. Unknown-size options (size 0, e.g. PornHub mp4 formats
  // with no filesize) are shown by default, labelled «حجم نامشخص» —
  // hiding them made real films look like "nothing found".
  async sendStreamOptions(p, showAll = false) {
    const all = p.options || [];
    const big = all.filter((o) => !(o.size > 0) || o.size > STREAM_MIN_BYTES);
    const shown = showAll ? all : big;
    const rows = shown.map((o) => [{
      text: o.btn, callback_data: `stdl:${p.id}:${all.indexOf(o)}`, style: 'primary',
    }]);
    if (!showAll && all.length > big.length) {
      rows.push([{ text: `👁️ نمایش بقیه (${all.length - big.length} ویدیوی زیر ۲۰ مگابایت)`, callback_data: `stdl:${p.id}:all`, style: 'success' }]);
    }
    rows.push([{ text: '❌ لغو دانلود', callback_data: `stdl:${p.id}:cancel`, style: 'danger' }]);
    const head = big.length
      ? `📡 <b>${escHtml(p.title || 'فیلم استریم')}</b>\n` +
        (p.duration ? `⏱ مدت‌زمان: <code>${escHtml(p.duration)}</code>\n` : '') +
        `\n🎬 کیفیت‌های پیدا‌شده (${big.length} مورد) — کیفیت و حجم را چک کنید و انتخاب کنید:`
      : `📡 <b>${escHtml(p.title || 'فیلم استریم')}</b>\n\n⚠️ هیچ ویدیویی بالای ۲۰ مگابایت پیدا نشد.\n${all.length ? 'فقط ویدیوهای کوچک پیدا شد؛ اگر خواستید با دکمه زیر ببینیدشان:' : ''}`;
    await tg(this.env, 'editMessageText', {
      chat_id: p.chat_id, message_id: p.msg_id, parse_mode: 'HTML',
      text: head, reply_markup: { inline_keyboard: rows },
    });
  }

  // ==================== Workers AI (free tier only) ====================
  aiNeuronKey() { return `ai_neurons:${new Date().toISOString().slice(0, 10)}`; }
  reserveNeurons(estimate) {
    const key = this.aiNeuronKey();
    const used = Number(this.kv[key] || 0);
    if (used + estimate > AI_DAILY_NEURON_CAP) return false;
    this.setKV(key, String(Math.round(used + estimate)));
    return true;
  }
  refundNeurons(estimate) {
    const key = this.aiNeuronKey();
    const used = Number(this.kv[key] || 0);
    this.setKV(key, String(Math.max(0, Math.round(used - estimate))));
  }

  async handleAi(request, url) {
    const key = request.headers.get('X-Runner-Key') || '';
    if (!this.env.RUNNER_KEY || key !== this.env.RUNNER_KEY) return json({ error: 'forbidden' }, 403);
    if (!this.env.AI) {
      return json({ error: 'ai_binding_missing', message: 'بایندینگ AI در کلودفلر فعال نیست.' }, 503);
    }
    try {
      if (url.pathname === '/ai/transcribe') return await this.aiTranscribe(request, url);
      if (url.pathname === '/ai/translate') return await this.aiTranslate(request);
    } catch (e) {
      return json({ error: 'ai_failed', message: String(e && e.message || e).slice(0, 250) }, 502);
    }
    return json({ error: 'not_found' }, 404);
  }

  async aiTranscribe(request, url) {
    const buf = await request.arrayBuffer();
    if (!buf.byteLength) return json({ error: 'empty_audio' }, 400);
    if (buf.byteLength > 25 * 1024 * 1024) return json({ error: 'audio_too_large' }, 413);
    const language = url.searchParams.get('language') || request.headers.get('X-Audio-Language') || 'en';
    let duration = Number(url.searchParams.get('duration') || request.headers.get('X-Audio-Duration') || 0);
    if (!duration || duration < 0) duration = (buf.byteLength * 8) / 32000; // assume 32 kbps mp3
    const estimate = Math.ceil((duration / 60) * WHISPER_NEURONS_PER_MIN);
    if (!this.reserveNeurons(estimate)) {
      return json({ error: 'ai_quota', message: 'سقف رایگان روزانه زیرنویس خودکار تمام شده است.' }, 429);
    }
    try {
      const result = await this.env.AI.run('@cf/openai/whisper-large-v3-turbo', {
        audio: arrayBufferToBase64(buf),
        task: 'transcribe',
        language,
        vad_filter: true,
        beam_size: 1,
      });
      let segments = Array.isArray(result?.segments) ? result.segments : [];
      segments = segments
        .map((sg) => ({ start: Number(sg.start) || 0, end: Number(sg.end) || 0, text: String(sg.text || '').trim() }))
        .filter((sg) => sg.text && sg.end > sg.start);
      if (!segments.length && result?.text) {
        segments = [{ start: 0, end: duration, text: String(result.text).trim() }];
      }
      return json({ ok: true, segments, text: result?.text || '' });
    } catch (e) {
      this.refundNeurons(estimate);
      throw e;
    }
  }

  async aiTranslate(request) {
    const d = await request.json().catch(() => ({}));
    const texts = Array.isArray(d.texts) ? d.texts.slice(0, 40).map((t) => String(t || '').slice(0, 1000)) : [];
    if (!texts.length) return json({ ok: true, texts: [] });
    const inChars = texts.reduce((a, t) => a + t.length, 0);
    // Llama 3.3 70B: 26,668 neurons/M input tokens, 204,805/M output tokens.
    const estInTokens = inChars / 3 + 220;
    const estOutTokens = inChars / 2.2;
    const estimate = Math.ceil((estInTokens / 1e6) * 26668 + (estOutTokens / 1e6) * 204805);
    if (!this.reserveNeurons(estimate)) {
      return json({ error: 'ai_quota', message: 'سقف رایگان روزانه زیرنویس خودکار تمام شده است.' }, 429);
    }
    try {
      const numbered = texts.map((t, i) => `${i + 1}. ${t.replace(/\s+/g, ' ').trim()}`).join('\n');
      const r = await this.env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
        messages: [
          {
            role: 'system',
            content:
              'You translate English film subtitles into natural, colloquial spoken Persian (محاوره‌ای و خودمونی), ' +
              'the way real people talk, never bookish or robotic. Keep slang, idioms and adult/body words accurate ' +
              'and natural in Persian; do not censor, soften, or mistranslate them. Keep each line short like a subtitle. ' +
              'Reply with ONLY the numbered translations, one per line, same numbers, nothing else.',
          },
          { role: 'user', content: numbered },
        ],
        max_tokens: 4096,
        temperature: 0.3,
      });
      const raw = String(r?.response || '');
      const out = new Array(texts.length).fill('');
      for (const line of raw.split('\n')) {
        const m = line.match(/^\s*(\d+)[.)\-]\s*(.+)$/);
        if (m) {
          const idx = Number(m[1]) - 1;
          if (idx >= 0 && idx < texts.length) out[idx] = m[2].trim();
        }
      }
      // Fallback per missing line: old m2m100 translator.
      for (let i = 0; i < texts.length; i++) {
        if (!out[i] && texts[i].trim()) {
          try {
            const fr = await this.env.AI.run('@cf/meta/m2m100-1.2b', {
              text: texts[i], source_lang: 'en', target_lang: 'fa',
            });
            out[i] = String(fr?.translated_text || fr?.text || fr?.response || '').trim();
          } catch { out[i] = texts[i]; }
        }
      }
      return json({ ok: true, texts: out });
    } catch (e) {
      this.refundNeurons(estimate);
      throw e;
    }
  }

  // ==================== Admin Panel & Sub-Panels ====================
  panelText() {
    const activeDl = [...this.jobs.values()].filter((j) => j.kind === 'dl' && ACTIVE.includes(j.status)).length;
    const activeTr = [...this.jobs.values()].filter((j) => j.kind === 'tr' && ACTIVE.includes(j.status)).length;
    const activeYt = [...this.jobs.values()].filter((j) => (j.kind === 'yt' || j.kind === 'tw') && ACTIVE.includes(j.status)).length;
    const queued = [...this.jobs.values()].filter((j) => j.status === 'queued').length;
    const expStr = this.cfg.link_hours === 0 ? '♾ دائمی (حذف نمی‌شود)' : `${this.cfg.link_hours} ساعت`;
    const ckStr = this.kv.cookies ? `🟢 فعال (${cookieSummary(this.kv.cookies)})` : '🔴 تنظیم نشده';

    return (
      `⚙️ <b>پنل مدیریت پیشرفته ربات</b>\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `🌐 <b>لینک مستقیم:</b> همزمان <code>${this.cfg.dl.max}</code> (فعال: ${activeDl}) | Threads: <code>${this.cfg.dl.threads}</code>\n` +
      `🧲 <b>تورنت:</b> همزمان <code>${this.cfg.tr.max}</code> (فعال: ${activeTr})\n` +
      `🎬 <b>یوتیوب / ایکس:</b> همزمان <code>${this.cfg.yt.max}</code> (فعال: ${activeYt})\n` +
      `🍪 <b>کوکی‌ها:</b> ${ckStr}\n` +
      `🔗 <b>انقضای لینک مستقیم:</b> <code>${expStr}</code> | فعال: <code>${this.links.size}</code>\n` +
      `👥 <b>کاربران:</b> <code>${this.users.size}</code> کاربر | <code>${this.admins.size + 1}</code> ادمین\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `📋 در صف انتظار: <code>${queued}</code>`
    );
  }

  panelKeyboard() {
    const expBtn = this.cfg.link_hours === 0 ? '♾ دائمی (0)' : `${this.cfg.link_hours} ساعت`;
    return {
      inline_keyboard: [
        [
          { text: '➖', callback_data: 'cfg:dl_max:-1', style: 'danger' },
          { text: `🌐 مستقیم: ${this.cfg.dl.max}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:dl_max:1', style: 'success' },
        ],
        [
          { text: '➖', callback_data: 'cfg:dl_threads:-1', style: 'danger' },
          { text: `⚡ Threads: ${this.cfg.dl.threads}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:dl_threads:1', style: 'success' },
        ],
        [
          { text: '➖', callback_data: 'cfg:tr_max:-1', style: 'danger' },
          { text: `🧲 تورنت: ${this.cfg.tr.max}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:tr_max:1', style: 'success' },
        ],
        [
          { text: `⏳ تنظیم دستی انقضا (${expBtn})`, callback_data: 'ask:link_hours', style: 'primary' },
        ],
        [
          { text: '🍪 مدیریت کوکی (YT/X)', callback_data: 'menu:cookies', style: 'primary' },
          { text: '👥 مدیریت کاربران', callback_data: 'menu:users', style: 'primary' },
        ],
        [
          { text: '🔄 بروزرسانی', callback_data: 'panel:refresh', style: 'success' },
          { text: '🧹 پاکسازی صف‌ها', callback_data: 'panel:clear', style: 'danger' },
        ],
      ],
    };
  }

  async sendAdminPanel(chatId, editMsgId = null) {
    const payload = { chat_id: chatId, parse_mode: 'HTML', text: this.panelText(), reply_markup: this.panelKeyboard() };
    if (editMsgId) await tg(this.env, 'editMessageText', { ...payload, message_id: editMsgId });
    else await tg(this.env, 'sendMessage', payload);
  }

  async sendCookiesPanel(chatId, editMsgId = null) {
    const text =
      `🍪 <b>مدیریت کوکی‌های یوتیوب و ایکس (توییتر)</b>\n\n` +
      `وضعیت فعلی: ${this.kv.cookies ? `🟢 <code>${escHtml(cookieSummary(this.kv.cookies))}</code>` : '🔴 کوکی ذخیره نشده'}\n\n` +
      `می‌توانید فایل <code>cookies.txt</code> (فرمت Netscape) را برای یوتیوب و ایکس یکی پس از دیگری آپلود کنید؛ کوکی‌های جدید با قبلی‌ها ادغام می‌شوند.`;
    const kb = {
      inline_keyboard: [
        [{ text: '📤 آپلود / افزودن فایل کوکی', callback_data: 'ask:cookies', style: 'success' }],
        [{ text: '🗑 حذف همه کوکی‌ها', callback_data: 'cookies:clear', style: 'danger' }],
        [{ text: '🔙 بازگشت به پنل', callback_data: 'panel:refresh', style: 'primary' }],
      ],
    };
    const payload = { chat_id: chatId, parse_mode: 'HTML', text, reply_markup: kb };
    if (editMsgId) await tg(this.env, 'editMessageText', { ...payload, message_id: editMsgId });
    else await tg(this.env, 'sendMessage', payload);
  }

  async sendUsersPanel(chatId, editMsgId = null) {
    const admList = [String(this.env.ADMIN_ID), ...this.admins].map((id, i) => `• <code>${id}</code>${i === 0 ? ' (اصلی)' : ''}`).join('\n');
    const usrList = this.users.size ? [...this.users].map((id) => `• <code>${id}</code>`).join('\n') : '• <i>خالی</i>';
    const text =
      `👥 <b>مدیریت کاربران و ادمین‌ها</b>\n\n` +
      `👑 <b>ادمین‌ها:</b>\n${admList}\n\n` +
      `👤 <b>کاربران مجاز:</b>\n${usrList}`;
    const kb = {
      inline_keyboard: [
        [
          { text: '➕ افزودن کاربر', callback_data: 'ask:add_user', style: 'success' },
          { text: '➖ حذف کاربر', callback_data: 'ask:del_user', style: 'danger' },
        ],
        [
          { text: '👑 افزودن ادمین', callback_data: 'ask:add_admin', style: 'success' },
          { text: '🗑 حذف ادمین', callback_data: 'ask:del_admin', style: 'danger' },
        ],
        [{ text: '🔙 بازگشت به پنل', callback_data: 'panel:refresh', style: 'primary' }],
      ],
    };
    const payload = { chat_id: chatId, parse_mode: 'HTML', text, reply_markup: kb };
    if (editMsgId) await tg(this.env, 'editMessageText', { ...payload, message_id: editMsgId });
    else await tg(this.env, 'sendMessage', payload);
  }

  async handleAdminCallback(cq, uid, chatId, msgId, data) {
    if (data === 'noop') return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });

    if (data.startsWith('cfg:')) {
      const [, key, deltaStr] = data.split(':');
      const delta = Number(deltaStr);
      if (key === 'dl_max') this.cfg.dl.max = clamp(this.cfg.dl.max + delta, 1, 5);
      if (key === 'dl_threads') this.cfg.dl.threads = clamp(this.cfg.dl.threads + delta, 1, 16);
      if (key === 'tr_max') this.cfg.tr.max = clamp(this.cfg.tr.max + delta, 1, 10);
      this.setJSON('cfg', this.cfg);
      await this.tick();
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ ذخیره شد' });
      await this.sendAdminPanel(chatId, msgId);
      return;
    }

    if (data === 'menu:cookies') {
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
      await this.sendCookiesPanel(chatId, msgId);
      return;
    }
    if (data === 'cookies:clear') {
      this.setKV('cookies', '');
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🗑 همه کوکی‌ها حذف شدند' });
      await this.sendCookiesPanel(chatId, msgId);
      return;
    }
    if (data === 'menu:users') {
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
      await this.sendUsersPanel(chatId, msgId);
      return;
    }
    if (data === 'ask:link_hours') {
      this.setJSON(`wait:${uid}`, { action: 'set_link_hours' });
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: '⏳ <b>مدت زمان اعتبار لینک‌های مستقیم را به ساعت وارد کنید:</b>\n• عدد <code>0</code> = دائمی (هرگز حذف نشود)\n• مثلاً <code>24</code> یا <code>48</code>\n(برای لغو /cancel بزنید)',
      });
      return;
    }
    if (data === 'ask:cookies') {
      this.setJSON(`wait:${uid}`, { action: 'upload_cookies' });
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: '🍪 <b>فایل <code>cookies.txt</code> را همین‌جا بفرستید</b> (یا متنش را پیست کنید).\nبرای لغو /cancel بزنید.',
      });
      return;
    }
    if (['ask:add_user', 'ask:del_user', 'ask:add_admin', 'ask:del_admin'].includes(data)) {
      const act = data.split(':')[1];
      this.setJSON(`wait:${uid}`, { action: act });
      const labels = {
        add_user: '➕ آیدی عددی کاربری که می‌خواهید اضافه کنید را بفرستید:',
        del_user: '➖ آیدی عددی کاربری که می‌خواهید حذف کنید را بفرستید:',
        add_admin: '👑 آیدی عددی ادمین جدید را بفرستید:',
        del_admin: '🗑 آیدی عددی ادمینی که می‌خواهید حذف کنید را بفرستید:',
      };
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
      await tg(this.env, 'sendMessage', { chat_id: chatId, text: labels[act] + '\n(برای لغو /cancel بزنید)' });
      return;
    }
    if (data === 'panel:refresh') {
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🔄 بروزرسانی شد' });
      await this.sendAdminPanel(chatId, msgId);
      return;
    }
    if (data === 'panel:clear') {
      for (const j of [...this.jobs.values()]) await this.cancelJob(j);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🧹 همه کارها پاکسازی شدند' });
      await this.sendAdminPanel(chatId, msgId);
    }
  }

  // ==================== Job Queue & Auto-Cleanup ====================
  addJob({ kind, chat_id, msg_id, rid = 0, url = '', torrent_file_id = '', title = '', custom_name = '', cover_file_id = '', opts = {},
    nb_url = '', film_key = null, meta = null, meta_status = '', meta_error = '', name_source = '', name_truncated = false, nb_pid = '',
    dup_status = '', dup_error = '', dup_confirmed = false,
    fix_for = '', fix_key = '', video_file_id = '', prev_outputs = null, only_outputs = null, retry_for = '' }) {
    // Monotonic sequence: the daily download queue is strict FIFO by
    // start-tap order, even for jobs created in the same millisecond.
    let seq = 0;
    try {
      seq = Number(this.kv.job_seq || 0) + 1;
      if (this.sql) this.setKV('job_seq', String(seq));
      else this.kv.job_seq = String(seq);
    } catch { seq = Date.now(); }
    const j = {
      id: randomHex(6), seq, kind, chat_id, msg_id, rid, url, torrent_file_id, cover_file_id,
      fix_for: fix_for || '', fix_key: fix_key || '', video_file_id: video_file_id || '',
      prev_outputs: prev_outputs || null,
      only_outputs: Array.isArray(only_outputs) ? only_outputs : null, retry_for: retry_for || '',
      opts: nb_url ? { ...opts, force_ext: opts.force_ext || '.mp4' } : opts,
      title: String(title || '').slice(0, 180), custom_name: String(custom_name || '').slice(0, 220),
      nb_url: nb_url || '', film_key: film_key || null, meta: meta || null,
      meta_status: meta_status || '', meta_error: meta_error || '',
      name_source: name_source || '', name_truncated: !!name_truncated, nb_pid: nb_pid || '',
      dup_status: dup_status || '', dup_error: dup_error || '', dup_confirmed: !!dup_confirmed,
      queue_pos_shown: 0, queue_shown_key: '',
      status: 'queued', created: Date.now(), started: 0, hb: Date.now(), run_id: 0,
      // attempt = runner generation. Restart bumps it before anything
      // else, so hooks from the old runner are rejected as stale even
      // if its GitHub run is slow to die. phase flips to 'processing'
      // when the source download finishes (restart then refuses).
      attempt: 1, phase: 'downloading',
      restart_count: 0, last_restart_at: 0, restart_armed_at: 0, restarting: false,
    };
    this.saveJob(j);
    return j;
  }

  // Persian NaughtyBlog/name diagnostic shared by the job status
  // message and the automation record's final progress message.
  nbDiagLine(x) {
    if (!x || !x.nb_url) return '';
    const manual = x.name_source === 'manual';
    if (x.meta_status === 'extracting') {
      return manual
        ? '\n🔎 اطلاعات NaughtyBlog هنوز در راهه؛ اسم دستی تو روی فایل می‌نشیند و برنده می‌ماند.'
        : '\n🔎 شروع شد؛ اسم خودکار وقتی اطلاعات رسید روی فایل می‌نشیند.';
    }
    if (x.meta_status === 'failed') {
      return `\n⚠️ استخراج اطلاعات NaughtyBlog ناموفق بود${x.meta_error ? ` (<code>${escHtml(String(x.meta_error).slice(0, 200))}</code>)` : ''}؛ ` +
        (manual
          ? 'اسم دستی تو سر جاش می‌ماند و پیش‌نمایش با دکمه‌ی «🔁 تلاش دوباره» توی پست‌ساز کامل می‌شود.'
          : 'اسم پیش‌فرض ماند و پیش‌نمایش با دکمه‌ی «🔁 تلاش دوباره» توی پست‌ساز کامل می‌شود.');
    }
    let line = '';
    if (x.meta_status === 'ok' && x.meta && x.meta.title) {
      line = `\n✅ اطلاعات NaughtyBlog: <b>${escHtml(x.meta.title)}</b>`;
      const autoName = x.custom_name || (x.outputs && x.outputs.title) || '';
      if (!manual && autoName) {
        line += `\n✏️ اسم خودکار روی فایل نشست: <code>${escHtml(autoName)}</code>`;
      } else if (manual) {
        line += '\n✏️ اسم دستی تو برنده ماند.';
      }
    }
    if (x.dup_status === 'error') {
      line += `\nℹ️ بررسی تکراری بودن ممکن نشد${x.dup_error ? ` (<code>${escHtml(String(x.dup_error).slice(0, 160))}</code>)` : ''}؛ دانلود قفل نشد و عادی ادامه داره.`;
    } else if (x.dup_confirmed && ['published', 'queued', 'local'].includes(x.dup_status)) {
      line += '\n⚠️ این فیلم تکراری بود و با تأیید خودت دانلودش شروع شد.';
    }
    return line;
  }

  nbJobDiagLine(j) { return this.nbDiagLine(j); }

  // 4-line progress message (screenshot / teaser / film / direct).
  // The runner edits the same message while working; the worker
  // renders queued/preparing/final states and owns the buttons.
  isProgJob(j) { return j && ['tr', 'st', 'dl', 'yt', 'tw', 'fixout'].includes(j.kind); }

  progTextForJob(j, header, footer = '') {
    const state = initialProgState(j.prev_outputs, j.only_outputs, j.kind === 'fixout' ? j.fix_key : '');
    if (j.prog) {
      for (const k of Object.keys(state)) if (j.prog[k]) state[k] = { ...state[k], ...j.prog[k] };
    }
    return renderProgressText({
      title: j.title || 'فیلم', state,
      header: header || '',
      footer: (footer || '') + this.nbJobDiagLine(j),
    });
  }

  async editProgJob(j, header, footer = '', buttons = null) {
    if (!j.msg_id) return;
    await tg(this.env, 'editMessageText', {
      chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
      text: this.progTextForJob(j, header, footer),
      reply_markup: { inline_keyboard: buttons === null
        ? activeJobButtons(j)
        : buttons },
    }).catch(() => {});
  }

  // ==================== Phase 3: daily download queue ====================
  // NB+magnet films (admin automation jobs) run strictly one at a
  // time, FIFO by start-tap sequence, each with its own panel
  // options stored on the job. A film counts as occupying the queue
  // from dispatch until its automation record reaches done/error
  // (archive -> main-bot links -> post-maker draft), so previews
  // enter the publish queue in queue order. Other job kinds keep
  // their existing per-kind limits and are not blocked by this queue.
  isNbQueueJob(j) {
    return !!(j && j.nb_url && ['tr', 'st', 'dl', 'yt', 'tw'].includes(j.kind) &&
      String(j.chat_id) === String(this.env.ADMIN_ID || ''));
  }

  nbQueuedJobs() {
    return [...this.jobs.values()]
      .filter((j) => this.isNbQueueJob(j) && j.status === 'queued')
      .sort((a, b) => ((a.seq || 0) - (b.seq || 0)) || (a.created - b.created));
  }

  queuePosition(j) {
    const idx = this.nbQueuedJobs().findIndex((x) => x.id === j.id);
    return idx >= 0 ? idx + 1 : 0;
  }

  // What currently occupies the NB queue (other than excludeJobId):
  // an active NB job, or a film whose automation is still running
  // after its download job was dropped. Stale automation records
  // (>15 min without an update) stop blocking so a dead automation
  // can never lock the daily queue forever; Carter can retry that
  // film manually from its progress message.
  nbQueueBlocker(excludeJobId = '') {
    for (const j of this.jobs.values()) {
      if (j.id !== excludeJobId && this.isNbQueueJob(j) && ACTIVE.includes(j.status)) {
        return { id: j.id, title: j.title || 'فیلم', stage: j.status };
      }
    }
    const now = Date.now();
    for (const k of Object.keys(this.kv)) {
      if (!k.startsWith('auto:')) continue;
      const rec = this.getJSON(k, null);
      if (!rec || !rec.nb_url || rec.jobId === excludeJobId) continue;
      if (String(rec.chatId) !== String(this.env.ADMIN_ID || '')) continue;
      if (now - (rec.updated || rec.created || 0) > 15 * 60 * 1000) continue;
      if (rec.status === 'pending' || rec.status === 'running') {
        return { id: rec.jobId, title: rec.title || 'فیلم', stage: 'automation' };
      }
      // Download job dropped (link_done) but done/automation not yet
      // settled: still occupying the queue.
      if (rec.status === 'awaiting_outputs' && !this.jobs.get(rec.jobId)) {
        return { id: rec.jobId, title: rec.title || 'فیلم', stage: 'automation' };
      }
    }
    return null;
  }

  queueStatusText() {
    const fa = (n) => String(n).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[d]);
    const stageFa = {
      starting: 'در حال آماده‌سازی سرور', downloading: 'در حال دانلود',
      uploading: 'در حال آپلود/پردازش خروجی‌ها', automation: 'دانلود تمام شده؛ اتوماسیون (آرشیو ← لینک‌ها ← پیش‌نمایش) در حال انجامه',
    };
    const blocker = this.nbQueueBlocker();
    const waiting = this.nbQueuedJobs();
    const lines = ['📋 <b>وضعیت صف دانلود</b>', '━━━━━━━━━━━━━━━━━━'];
    if (blocker) {
      lines.push(`🎬 <b>الان در حال آماده‌شدن:</b> ${escHtml(blocker.title)}`);
      lines.push(`⏳ مرحله: ${stageFa[blocker.stage] || blocker.stage}`);
    } else {
      lines.push('🎬 الان هیچ فیلم NaughtyBlog در حال دانلود نیست.');
    }
    lines.push('');
    if (waiting.length) {
      lines.push(`⏳ <b>منتظرها (${fa(waiting.length)} فیلم، به ترتیب شروع):</b>`);
      waiting.forEach((j, i) => {
        lines.push(`${fa(i + 1)}. ${escHtml(j.title || 'فیلم')} — نفر ${fa(i + 1)}`);
      });
      lines.push('\nهر فیلم که تمام شد (موفق یا خطای نهایی)، نفر بعدی خودش شروع می‌شه و پیام پیشرفتش میاد.');
    } else {
      lines.push('⏳ صف انتظار خالیه؛ فیلم بعدی که شروع کنی، اگه چیزی در حال دانلود نباشه فوری شروع می‌شه.');
    }
    const otherActive = [...this.jobs.values()]
      .filter((j) => ACTIVE.includes(j.status) && !this.isNbQueueJob(j) && j.kind !== 'tolink').length;
    if (otherActive) {
      lines.push(`\nℹ️ دانلودهای دیگه (غیر از فیلم‌های NaughtyBlog صف روزانه): ${fa(otherActive)} مورد در حال اجرا؛ صف روزانه فقط فیلم‌های NaughtyBlog رو یکی‌یکی می‌کنه.`);
    }
    return lines.join('\n');
  }

  // Re-render queued NB messages whose position/blocker changed.
  async refreshQueuedMsgs() {
    for (const j of this.nbQueuedJobs()) {
      const pos = this.queuePosition(j);
      const blocker = this.nbQueueBlocker(j.id);
      const key = `${pos}|${blocker ? blocker.id : ''}`;
      if (j.queue_shown_key !== key) await this.updateQueuedMsg(j, true);
    }
  }

  scheduleTick() {
    try {
      const p = this.tick();
      if (this.state && this.state.waitUntil) {
        this.state.waitUntil(Promise.resolve(p)
          .catch((e) => console.error('tick', e)));
      }
    } catch (e) { console.error('tick', e); }
  }

  async updateQueuedMsg(j, forceQueue = false) {
    if (this.isProgJob(j)) {
      if (this.isNbQueueJob(j) && j.status === 'queued') {
        const pos = this.queuePosition(j);
        const blocker = this.nbQueueBlocker(j.id);
        if (pos > 0 && (forceQueue || blocker || pos > 1)) {
          const fa = (n) => String(n).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[d]);
          j.queue_pos_shown = pos;
          j.queue_shown_key = `${pos}|${blocker ? blocker.id : ''}`;
          this.saveJob(j);
          await this.editProgJob(j,
            `⏳ <b>در صف دانلود، نفر ${fa(pos)}</b>`,
            (blocker ? `\n🎬 الان در حال آماده‌شدن: <b>${escHtml(blocker.title)}</b>؛ این فیلم با گزینه‌های خودش منتظره و نوبتش که شد خودش شروع می‌شه.` : '\nاین فیلم با گزینه‌های خودش منتظره و نوبتش که شد خودش شروع می‌شه.'),
            [
              [{ text: '❌ لغو این فیلم از صف', callback_data: `cancel:${j.id}`, style: 'danger' }],
              [{ text: '📋 وضعیت صف دانلود', callback_data: 'dlqueue', style: 'primary' }],
            ]);
          return;
        }
        j.queue_shown_key = '';
        this.saveJob(j);
      }
      await this.editProgJob(j, '🕒 <b>در صف انتظار...</b>');
      return;
    }
    await tg(this.env, 'editMessageText', {
      chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
      text: `🕒 <b>در صف انتظار...</b>\n📄 <code>${escHtml(j.title)}</code>` + this.nbJobDiagLine(j),
      reply_markup: { inline_keyboard: activeJobButtons(j) },
    });
  }

  async cancelJob(j) {
    if (j.run_id && this.env.GH_TOKEN && this.env.GH_REPO) {
      try { await this.gh(`/repos/${this.env.GH_REPO}/actions/runs/${j.run_id}/cancel`, { method: 'POST' }); } catch {}
    }
    this.dropJob(j.id);
    if (j.kind === 'fixout' && j.fix_for) {
      const rec = this.loadAuto(j.fix_for);
      if (rec) { rec.fix = null; rec.fix_queue = []; this.saveAuto(rec); }
    }
    if (j.retry_for) {
      const rec = this.loadAuto(j.retry_for);
      if (rec && rec.retry_job_id === j.id) {
        rec.retry_job_id = ''; rec.status = 'error'; rec.error = 'تلاش مجدد لغو شد.';
        this.saveAuto(rec);
      }
    }
    this.cleanupAwaitingAuto(j.id);
    await this.tick();
  }

  async handleDeleteRec(cq, uid, data) {
    const answer = (text, alert = false) => tg(this.env, 'answerCallbackQuery', {
      callback_query_id: cq.id, text, show_alert: alert,
    });
    const m = data.match(/^delrec(_yes|_no)?:([A-Za-z0-9_-]{1,64})$/);
    if (!m) return answer('⚠️ این دکمه قدیمی شده.', true);
    const [, action, jobId] = m;
    const rec = this.loadAuto(jobId);
    if (!rec) {
      if (action === '_yes') {
        await tg(this.env, 'editMessageText', {
          chat_id: cq.message.chat.id, message_id: cq.message.message_id,
          parse_mode: 'HTML', text: '🗑 <b>این کار حذف/کنسل شد</b>',
          reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
      }
      return answer('این کار قبلاً حذف شده ✅');
    }
    if (!this.isAdmin(uid) && String(rec.chatId) !== String(uid)) {
      return answer('⛔ دسترسی ندارید.', true);
    }
    if (rec.status === 'done' && !missingOutputKeys(rec).length) {
      return answer('این کار کامل شده و حذف نمی‌شه ✅', true);
    }
    const chatId = rec.chatId, msgId = rec.prog_msg_id || cq.message.message_id;
    if (!action) {
      rec.del_armed_at = Date.now();
      this.saveAuto(rec);
      await answer('⚠️ تأیید حذف');
      await tg(this.env, 'editMessageText', {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        text: `🗑 <b>حذف / کنسل این کار؟</b>\n🎬 <code>${escHtml(String(rec.title || rec.jobId).slice(0, 120))}</code>\nآیا مطمئن هستید؟ رکورد و دکمه‌های تلاش مجدد حذف می‌شن و اگه سروری در حال اجرا باشه قطع می‌شه.`,
        reply_markup: { inline_keyboard: [[
          { text: '✅ بله، حذف شود', callback_data: `delrec_yes:${jobId}`, style: 'danger' },
          { text: '❌ خیر', callback_data: `delrec_no:${jobId}`, style: 'primary' },
        ]] },
      }).catch(() => {});
      return;
    }
    if (action === '_no') {
      rec.del_armed_at = 0;
      this.saveAuto(rec);
      await answer('حذف نشد ✅');
      await this.updateProgMessage(rec, {
        header: rec.status === 'error' ? '❌ <b>کار کامل نشد</b>' : '',
        footer: rec.error ? `\n🔍 خطا: <code>${escHtml(String(rec.error).slice(0, 300))}</code>` : '',
      });
      return;
    }
    const linked = [...this.jobs.values()].filter((j) =>
      j.id === jobId || j.retry_for === jobId || j.fix_for === jobId ||
      (rec.retry_job_id && j.id === rec.retry_job_id) ||
      (rec.fix && j.id === rec.fix.job_id));
    for (const j of linked) {
      if (j.run_id && this.env.GH_TOKEN && this.env.GH_REPO) {
        try { await this.gh(`/repos/${this.env.GH_REPO}/actions/runs/${j.run_id}/cancel`, { method: 'POST' }); } catch {}
      }
      this.dropJob(j.id);
    }
    this.setKV('delrec:' + jobId, String(Date.now()));
    this.delKV(this.autoKey(jobId));
    await answer('🗑 حذف/کنسل شد ✅');
    await tg(this.env, 'editMessageText', {
      chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
      text: `🗑 <b>این کار حذف/کنسل شد</b>\n🎬 <code>${escHtml(String(rec.title || rec.jobId).slice(0, 120))}</code>`,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {});
    await this.tick();
  }

  // Why «شروع مجدد» must not run right now ('' = it may). Checked on
  // every tap, so a stale button on an old message can never restart
  // a queued/uploading/finished job or duplicate ready outputs.
  restartBlockReason(j) {
    if (!RESTARTABLE_KINDS.includes(j.kind)) return 'برای این نوع کار «شروع مجدد» نیست.';
    if (j.restarting) return '⏳ شروع مجدد در حال انجامه؛ یه لحظه صبر کن.';
    if (j.status === 'queued') {
      return 'این فیلم هنوز توی صفه و دانلودش شروع نشده؛ نیازی به شروع مجدد نیست.';
    }
    const rec = this.loadAuto(j.retry_for || j.id);
    const videoReady = !!(rec && outputState(rec, 'video') === 'ready');
    if (j.status === 'uploading' || j.phase === 'processing' || videoReady ||
        (j.prog && j.prog.video && j.prog.video.state === 'done')) {
      return 'فیلم دانلود شده و الان مرحله پردازش/آپلوده؛ شروع مجدد اینجا خروجی‌ها رو تکراری می‌کنه، پس انجام نشد.';
    }
    if (!['starting', 'downloading'].includes(j.status)) return 'این کار دیگر فعال نیست.';
    const waitMs = RESTART_COOLDOWN_MS - (Date.now() - (j.last_restart_at || 0));
    if (j.last_restart_at && waitMs > 0) {
      return `⏳ تازه شروع مجدد شد و سرور تازه در حال راه‌افتادنه؛ ${Math.ceil(waitMs / 1000)} ثانیه دیگه اگه باز کند بود دوباره بزن.`;
    }
    return '';
  }

  async handleRestartCallback(cq, uid, id) {
    const answer = (text, alert = false) => tg(this.env, 'answerCallbackQuery', {
      callback_query_id: cq.id, text, show_alert: alert,
    });
    const j = this.jobs.get(id);
    if (!j) return answer('این کار دیگر فعال نیست.');
    if (!this.isAdmin(uid) && String(j.chat_id) !== uid) {
      return answer('⛔ دسترسی ندارید.', true);
    }
    const blocked = this.restartBlockReason(j);
    if (blocked) return answer(blocked, true);
    // Two taps: the downloaded part lives on the old runner and is
    // lost, so one accidental tap must not throw it away. The armed
    // state lives on the job, so the runner editing the progress
    // message every few seconds cannot wipe the confirmation.
    const now = Date.now();
    if (!j.restart_armed_at || now - j.restart_armed_at > RESTART_CONFIRM_MS) {
      j.restart_armed_at = now;
      this.saveJob(j);
      return answer('⚠️ شروع مجدد یعنی سرور فعلی قطع و دانلود از صفر با سرور تازه شروع می‌شه. برای تأیید، دوباره «شروع مجدد» رو بزن.', true);
    }
    j.restart_armed_at = 0;
    this.saveJob(j);
    await answer('🔁 شروع مجدد؛ سرور قبلی قطع و دانلود از نو شروع می‌شه');
    await this.restartJob(j);
  }

  // Cancel every still-active GitHub run of this job. The fresh
  // attempt is not dispatched yet at this point, so any active run
  // carrying this job's name belongs to an old attempt — including
  // one whose run_id the worker never learned (restart tapped while
  // the runner was still installing). Best-effort: the attempt bump
  // in restartJob already makes old-runner hooks stale, so a failed
  // cancel API call cannot resurrect the old download.
  async cancelGithubRunsForJob(j, knownRunId = 0) {
    if (!this.env.GH_TOKEN || !this.env.GH_REPO) return 0;
    const ids = new Set();
    if (Number(knownRunId)) ids.add(Number(knownRunId));
    try {
      const r = await this.gh(
        `/repos/${this.env.GH_REPO}/actions/runs?event=repository_dispatch&per_page=100`,
        { signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const data = await r.json().catch(() => ({}));
        for (const run of data.workflow_runs || []) {
          if (run.name === `${j.kind}-${j.id}` && run.status !== 'completed') ids.add(run.id);
        }
      }
    } catch {}
    let cancelled = 0;
    for (const runId of ids) {
      try {
        const r = await this.gh(
          `/repos/${this.env.GH_REPO}/actions/runs/${runId}/cancel`,
          { method: 'POST', signal: AbortSignal.timeout(8000) });
        if (r.ok) cancelled++;
      } catch {}
    }
    return cancelled;
  }

  // Real restart, same job: bump the runner generation first (old
  // hooks become stale immediately), cancel the old GitHub run(s),
  // reset only the download state, then re-dispatch through the
  // normal queue. Job id, queue sequence/position, options, name,
  // metadata and already-ready outputs are all preserved; only the
  // partial download on the old runner is discarded.
  async restartJob(j) {
    const now = Date.now();
    const oldRunId = Number(j.run_id) || 0;
    j.restarting = true;
    j.restart_armed_at = 0;
    j.attempt = (Number(j.attempt) || 1) + 1;
    j.restart_count = (Number(j.restart_count) || 0) + 1;
    j.last_restart_at = now;
    j.status = 'queued';
    j.phase = 'downloading';
    j.started = 0;
    j.hb = now;
    j.run_id = 0;
    j.prog = initialProgState(j.prev_outputs, j.only_outputs, '');
    j.queue_pos_shown = 0;
    j.queue_shown_key = '';
    this.saveJob(j);

    const rec = this.loadAuto(j.retry_for || j.id);
    let readyLabels = [];
    if (rec) {
      readyLabels = OUTPUT_DEFS
        .filter((d) => d.key !== 'video' && outputState(rec, d.key) === 'ready')
        .map((d) => d.label);
      rec.attempt = j.attempt;
      rec.prog = initialProgState(rec.outputs, j.only_outputs, '');
      rec.error = '';
      rec.job_spec = jobSpecFrom(j);
      if (rec.status !== 'done' && rec.status !== 'running') {
        if (j.retry_for) { rec.status = 'retrying'; rec.retry_job_id = j.id; }
        else rec.status = 'awaiting_outputs';
      }
      this.saveAuto(rec);
    }

    const readyNote = readyLabels.length
      ? `\n✅ خروجی آماده (${readyLabels.join('، ')}) سر جاش می‌مونه و دوباره ساخته نمی‌شه.`
      : '';
    if (this.isProgJob(j)) {
      await this.editProgJob(j, '🔁 <b>شروع مجدد...</b>',
        `\nسرور قبلی قطع شد و دانلود با سرور تازه از صفر شروع می‌شه.${readyNote}`,
        [[{ text: '❌ لغو', callback_data: `cancel:${j.id}`, style: 'danger' }]]);
    } else {
      await tg(this.env, 'editMessageText', {
        chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
        text: `🔁 <b>شروع مجدد...</b>\nسرور قبلی قطع شد و دانلود با سرور تازه از صفر شروع می‌شه.${readyNote}\n📄 <code>${escHtml(j.title)}</code>`,
        reply_markup: { inline_keyboard: activeJobButtons(j) },
      }).catch(() => {});
    }

    await this.cancelGithubRunsForJob(j, oldRunId).catch(() => {});
    j.restarting = false;
    this.saveJob(j);
    await this.tick();
    // Honest state if limits/queue kept it waiting instead of starting.
    const cur = this.jobs.get(j.id);
    if (cur && cur.status === 'queued') await this.updateQueuedMsg(cur, true);
    return cur;
  }

  async alarm() { await this.tick(); }

  async tick() {
    if (this.ticking) { this.again = true; return this.ticking; }
    this.ticking = (async () => {
      try { do { this.again = false; await this.tickOnce(); } while (this.again); }
      finally { this.ticking = null; }
    })();
    return this.ticking;
  }

  async tickOnce() {
    const now = Date.now();

    for (const j of [...this.jobs.values()]) {
      if (!ACTIVE.includes(j.status)) continue;
      if (j.status === 'starting' && now - j.started > 60000 && this.env.GH_TOKEN && this.env.GH_REPO) {
        // Watchdog: ask GitHub what the runner is actually doing, so a queued
        // or failed run never leaves the user staring at "preparing" forever.
        try {
          const r = await this.gh(`/repos/${this.env.GH_REPO}/actions/runs?event=repository_dispatch&per_page=15`);
          if (r.ok) {
            const data = await r.json();
            const run = (data.workflow_runs || []).find((x) => x.name === `${j.kind}-${j.id}`);
            if (run) {
              j.run_id = run.id;
              this.saveJob(j);
              const mins = Math.max(1, Math.round((now - j.started) / 60000));
              if (run.status === 'completed' && run.conclusion !== 'success') {
                this.dropJob(j.id);
                await this.finalizeProgError(j, `سرور گیت‌هاب قبل از شروع دانلود متوقف شد (${run.conclusion || 'نامشخص'}).`);
                continue;
              }
              const label = run.status === 'queued' || run.status === 'waiting' || run.status === 'pending'
                ? '⏳ در صف سرورهای گیت‌هاب است'
                : '🔧 سرور گیت‌هاب روشن شده و در حال نصب ابزارهاست';
              if (this.isProgJob(j)) {
                await this.editProgJob(j, `🚀 <b>در حال آماده‌سازی سرور گیت‌هاب...</b> (${mins} دقیقه)`, `\n${label}`);
              } else {
                await tg(this.env, 'editMessageText', {
                  chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
                  text: `🚀 <b>در حال آماده‌سازی سرور گیت‌هاب...</b> (${mins} دقیقه)\n${label}\n📄 <code>${escHtml(j.title)}</code>` + this.nbJobDiagLine(j),
                  reply_markup: { inline_keyboard: activeJobButtons(j) },
                });
              }
            }
          }
        } catch {}
      }
      if (j.status === 'starting' && now - j.started > START_TIMEOUT) {
        this.dropJob(j.id);
        await this.finalizeProgError(j, 'گیت‌هاب این کار را به موقع شروع نکرد.');
      } else if (j.status !== 'starting' && now - (j.hb || now) > HB_TIMEOUT) {
        this.dropJob(j.id);
        await this.finalizeProgError(j, 'ارتباط با سرور گیت‌هاب قطع شد (۵ دقیقه بدون خبر).');
      }
    }

    const limits = { dl: this.cfg.dl.max, tr: this.cfg.tr.max, tolink: 3, yt: this.cfg.yt.max, tw: this.cfg.yt.max, st: this.cfg.yt.max, fixout: 2 };
    // Phase 3 daily queue: only the head NB film may dispatch, and
    // only while no other NB film/automation occupies the queue.
    let nbCandidateId = null;
    if (!this.nbQueueBlocker()) {
      const head = this.nbQueuedJobs()[0];
      if (head) nbCandidateId = head.id;
    }
    for (const kind of ['fixout', 'dl', 'tr', 'tolink', 'yt', 'tw', 'st']) {
      const mine = [...this.jobs.values()].filter((j) => j.kind === kind);
      let active = mine.filter((j) => ACTIVE.includes(j.status)).length;
      const queued = mine.filter((j) => j.status === 'queued')
        .sort((a, b) => ((a.seq || 0) - (b.seq || 0)) || (a.created - b.created));

      for (const j of queued) {
        if (this.isNbQueueJob(j) && j.id !== nbCandidateId) continue;
        if (active >= limits[kind]) break;
        const wasNbCandidate = j.id === nbCandidateId;
        j.status = 'starting';
        j.started = now;
        j.hb = now;
        j.queue_pos_shown = 0;
        j.queue_shown_key = '';
        this.saveJob(j);

        const r = await this.dispatch({ id: j.id, kind: j.kind, attempt: Number(j.attempt) || 1 });
        if (!r.ok) {
          this.dropJob(j.id);
          await this.finalizeProgError(j, `خطا در ارسال به گیت‌هاب: ${r.error}`);
          if (wasNbCandidate) {
            // A failed head never locks the queue: promote the next
            // film (same tick if its kind loop is still ahead,
            // otherwise the again-loop re-runs dispatch).
            const head = this.nbQueuedJobs()[0];
            nbCandidateId = head ? head.id : null;
            this.again = true;
          }
          continue;
        }
        if (wasNbCandidate) nbCandidateId = null;
        if (this.isProgJob(j)) {
          await this.editProgJob(j, '🚀 <b>در حال آماده‌سازی سرور گیت‌هاب...</b>');
        } else {
          await tg(this.env, 'editMessageText', {
            chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
            text: `🚀 <b>در حال آماده‌سازی سرور گیت‌هاب...</b>\n📄 <code>${escHtml(j.title)}</code>` + this.nbJobDiagLine(j),
            reply_markup: { inline_keyboard: activeJobButtons(j) },
          });
        }
        active++;
      }
    }

    // Daily queue: positions of waiting films may have changed.
    await this.refreshQueuedMsgs().catch((e) => console.error('queue refresh', e));

    // Delete expired links (skip permanent links where exp >= NEVER_SEC * 1000)
    for (const l of [...this.links.values()]) {
      if (l.exp < NEVER_SEC * 1000 && l.exp <= now) {
        const ids = l.ids || [];
        for (let k = 0; k < ids.length; k += 100) {
          await tg(this.env, 'deleteMessages', { chat_id: l.chat, message_ids: ids.slice(k, k + 100) }).catch(() => {});
        }
        this.dropLink(l.id);
      }
    }

    // Clean old probes (> 1 hour)
    for (const p of [...this.probes.values()]) {
      if (now - p.created > 3600 * 1000) this.dropProbe(p.id);
    }

    // Clean old automation records (> 30 days)
    for (const k of Object.keys(this.kv)) {
      if (!k.startsWith('auto:')) continue;
      const rec = this.getJSON(k, null);
      if (rec && now - (rec.updated || rec.created || 0) > 30 * 24 * 3600 * 1000) this.delKV(k);
    }

    // Clean expired per-link options panels
    this.cleanupPending();

    let next = Infinity;
    if ([...this.jobs.values()].some((j) => ACTIVE.includes(j.status) || j.status === 'queued')) {
      next = Math.min(next, now + 30000);
    }
    if (Object.keys(this.kv).some((k) => k.startsWith('opt:'))) {
      next = Math.min(next, now + 10 * 60 * 1000);
    }
    for (const l of this.links.values()) {
      if (l.exp < NEVER_SEC * 1000) next = Math.min(next, Math.max(now + 10000, l.exp + 2000));
    }
    if (next !== Infinity) await this.state.storage.setAlarm(next);
  }


  // ==================== Janfada Automation (Phase 1) ====================
  // After a film job delivers screenshot/teaser/video/direct-link to Carter,
  // copy the 4 outputs (in order, captions removed) into the archive channel,
  // ask the main bot (@Janfadaxxxbot) to create its 3 normal links +
  // direct-only link, then hand those links to the post-maker as a prefilled
  // draft. Carter's own delivery is untouched; any failure here only sends
  // him a diagnostic with a retry button (manual fallback always possible).
  autoKey(jobId) { return 'auto:' + jobId; }
  loadAuto(jobId) { return this.getJSON(this.autoKey(jobId), null); }
  saveAuto(rec) { rec.updated = Date.now(); this.setJSON(this.autoKey(rec.jobId), rec); }

  async internalCall(binding, fallbackUrl, path, body, opts = {}) {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-auto-key': this.env.AUTO_KEY || '' },
      body: JSON.stringify(body),
    };
    if (opts.timeoutMs && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
      init.signal = AbortSignal.timeout(opts.timeoutMs);
    }
    const r = binding && typeof binding.fetch === 'function'
      ? await binding.fetch('https://internal' + path, init)
      : await fetch(fallbackUrl.replace(/\/$/, '') + path, init);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      const diag = Array.isArray(j.diag) && j.diag.length
        ? ' — ' + j.diag.join(' | ').slice(0, 400) : '';
      throw new Error(`${path} HTTP ${r.status}${j.error ? ' (' + j.error + ')' : ''}${diag}`);
    }
    return j;
  }

  // Phase 2: pre-create the automation record at Start so the
  // /hook/link_done job-drop can never lose film_key/meta before
  // /hook/done arrives. maybeStartAutomation merges into this record.
  // Pre-create the record at Start for every torrent/direct/stream
  // job: it carries the 4-line progress message id, the job spec
  // (for an explicit retry tap) and partial outputs, so a failure
  // never loses the state needed to redo only the incomplete
  // stages. Janfada automation still only runs for the admin.
  precreateAuto(j) {
    if (!j || !['tr', 'st', 'dl'].includes(j.kind)) return null;
    const existing = this.loadAuto(j.id);
    if (existing) {
      if (!existing.prog_msg_id && j.msg_id) existing.prog_msg_id = j.msg_id;
      if (!existing.job_spec) existing.job_spec = jobSpecFrom(j);
      if (!existing.title) existing.title = j.title || '';
      if (!existing.attempt) existing.attempt = Number(j.attempt) || 1;
      this.saveAuto(existing);
      return existing;
    }
    const rec = {
      jobId: j.id, chatId: j.chat_id, kind: j.kind, archive: {}, links: null,
      nb_url: j.nb_url || '', film_key: j.film_key || null, meta: j.meta || null,
      meta_status: j.meta_status || '', meta_error: j.meta_error || '',
      name_source: j.name_source || '', nb_pid: j.nb_pid || '',
      custom_name: j.custom_name || '', name_truncated: !!j.name_truncated,
      outputs: {}, prog: initialProgState(null, null, ''),
      prog_msg_id: j.msg_id || 0, title: j.title || '',
      attempt: Number(j.attempt) || 1,
      job_spec: jobSpecFrom(j),
      status: 'awaiting_outputs', created: Date.now(),
    };
    this.saveAuto(rec);
    return rec;
  }

  cleanupAwaitingAuto(jobId) {
    const rec = this.loadAuto(jobId);
    if (rec && rec.status === 'awaiting_outputs') this.delKV(this.autoKey(jobId));
  }

  // Merge runner-reported progress/outputs into the record.
  mergeProg(rec, prog, outputs) {
    if (prog && typeof prog === 'object') {
      rec.prog = rec.prog || initialProgState(null, null, '');
      for (const def of OUTPUT_DEFS) {
        if (prog[def.key] && typeof prog[def.key] === 'object') {
          rec.prog[def.key] = { ...(rec.prog[def.key] || {}), ...prog[def.key] };
        }
      }
    }
    if (outputs && typeof outputs === 'object') {
      if (rec.nb_url && rec.meta_status === 'ok' && rec.name_source !== 'manual' &&
          rec.custom_name && outputs.title &&
          outputs.title !== rec.custom_name.replace(/\.mp4$/i, '')) {
        outputs = { ...outputs, title: rec.custom_name.replace(/\.mp4$/i, '') };
      }
      rec.outputs = rec.outputs || {};
      for (const [k, v] of Object.entries(outputs)) {
        if (v !== null && v !== undefined && v !== '') rec.outputs[k] = v;
      }
      if (outputs.title) rec.title = outputs.title;
    }
  }

  // Edit the original status message into its final 4-line state
  // with ready/retry buttons. No new message is sent.
  async updateProgMessage(rec, { header = '', footer = '', buttons = undefined } = {}) {
    if (!rec || !rec.prog_msg_id) return;
    const state = progStateFromRec(rec);
    const diag = this.nbDiagLine(rec);
    const text = renderProgressText({
      title: (rec.outputs && rec.outputs.title) || rec.title || 'فیلم',
      state, header,
      footer: (footer || '') + (diag && !(footer || '').includes(diag.trim()) ? diag : ''),
    });
    const rows = buttons === undefined ? progressButtons(rec) : buttons;
    await tg(this.env, 'editMessageText', {
      chat_id: rec.chatId, message_id: rec.prog_msg_id, parse_mode: 'HTML',
      text,
      ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}),
    }).catch(() => {});
  }

  // Job failed (runner / dispatch / watchdog): keep the record,
  // mark the active line(s) error, leave waiting lines waiting,
  // and put per-output + overall retry buttons under the same
  // progress message. Nothing restarts by itself.
  async finalizeProgError(job, error, prog = null, outputs = null) {
    const recId = (job && (job.retry_for || job.fix_for)) || (job && job.id);
    const rec = recId ? this.loadAuto(recId) : null;
    if (!rec) {
      if (job && job.msg_id) {
        if (this.isProgJob(job)) {
          const j2 = { ...job, prog: markProgError(job.prog || prog) };
          await this.editProgJob(j2, '❌ <b>خطا</b>', `\n🔍 <code>${escHtml(String(error || 'نامشخص').slice(0, 300))}</code>`, []);
        } else {
          await tg(this.env, 'editMessageText', {
            chat_id: job.chat_id, message_id: job.msg_id, parse_mode: 'HTML',
            text: `❌ <b>خطا:</b>\n<code>${escHtml(String(error || 'نامشخص').slice(0, 300))}</code>`,
          }).catch(() => {});
        }
      }
      return null;
    }
    this.mergeProg(rec, prog || job.prog, outputs);
    rec.prog = markProgError(rec.prog);
    rec.status = 'error';
    rec.error = String(error || 'نامشخص').slice(0, 500);
    if (rec.retry_job_id === job.id) rec.retry_job_id = '';
    if (rec.fix && rec.fix.job_id === job.id) rec.fix = null;
    this.saveAuto(rec);
    await this.updateProgMessage(rec, {
      header: '❌ <b>کار کامل نشد</b>',
      footer: `\n🔍 خطا: <code>${escHtml(rec.error.slice(0, 300))}</code>` +
        '\n🔁 با دکمه‌های زیر فقط مرحله‌های ناقص دوباره انجام می‌شن؛ خروجی‌های آماده دست نمی‌خورن.',
    });
    // Final error releases the daily queue: next film starts itself.
    this.scheduleTick();
    return rec;
  }

  // Phase 2 async metadata extraction (post-maker /internal/extract).
  // Never breaks the magnet flow: failure only marks the panel/job.
  async extractNbMeta(pid, nbUrl, forceRetry = false) {
    let result = null;
    let error = '';
    try {
      if (!this.env.AUTO_KEY) throw new Error('AUTO_KEY روی ورکر دانلودر تنظیم نشده است.');
      // Post-maker runs GitHub-runner extraction and answers
      // pending meanwhile. Measured on live nbjob records
      // (2026-12-19): dispatch->done is typically 17-19s, with
      // GitHub-runner queue outliers of several minutes, so poll
      // fast early (2-5s) and back off, keeping a ~6min window.
      // Panel stays usable meanwhile; manual rename always wins.
      let earlyKey = '';
      const startedAt = Date.now();
      for (let attempt = 0; ; attempt++) {
        const res = await this.internalCall(
          this.env.POST_BOT,
          this.env.POST_BOT_URL || 'https://janfada-post-bot.r-danger7.workers.dev',
          '/internal/extract',
          { nb_url: nbUrl, retry: forceRetry && attempt === 0 },
          { timeoutMs: 30000 });
        if (res.pending) {
          // Pending answers carry film_key immediately: store it and
          // run the duplicate check on the open panel right away, so
          // the warning is there before Carter taps Start.
          if (res.film_key && res.film_key !== earlyKey) {
            earlyKey = res.film_key;
            await this.applyFilmKeyEarly(pid, earlyKey)
              .catch((e) => console.error('dup early', e));
          }
          const elapsed = Date.now() - startedAt;
          if (elapsed > 6 * 60 * 1000) {
            throw new Error('استخراج رانر ناتی‌بلاگ بیش از حد طول کشید؛ '
              + (Array.isArray(res.diag) ? res.diag.join(' | ').slice(0, 300) : ''));
          }
          await new Promise((r) => setTimeout(r, nbPollDelayMs(attempt)));
          continue;
        }
        result = {
          film_key: res.film_key || null,
          meta: res.meta ? JSON.parse(JSON.stringify(res.meta)) : null,
        };
        break;
      }
      if (!result || (!result.meta && !result.film_key)) {
        throw new Error('پاسخ استخراج خالی بود');
      }
    } catch (e) {
      error = (e && (e.name === 'TimeoutError' || e.name === 'AbortError'))
        ? 'مهلت استخراج تمام شد'
        : String((e && e.message) || e).slice(0, 500);
    }
    await this.applyExtractResult(pid, result, error);
  }

  // film_key known before metadata lands: attach it wherever the
  // film currently lives and duplicate-check the open panel.
  async applyFilmKeyEarly(pid, filmKey) {
    if (!filmKey) return;
    let pending = this.getPending(pid);
    if (!pending) {
      for (const k of Object.keys(this.kv)) {
        if (!k.startsWith('opt:')) continue;
        const cand = this.getJSON(k, null);
        if (cand && cand.nb_pid === pid) { pending = this.getPending(cand.id); break; }
      }
    }
    if (pending) {
      if (!pending.film_key) {
        pending.film_key = filmKey;
        this.savePending(pending);
      }
      await this.checkDuplicatePanel(pending.id);
      return;
    }
    for (const probe of this.probes.values()) {
      if (probe.nb_pid === pid && !probe.film_key) {
        probe.film_key = filmKey;
        this.saveProbe(probe);
      }
    }
    for (const j of this.jobs.values()) {
      if (j.nb_pid === pid && !j.film_key) {
        j.film_key = filmKey;
        this.saveJob(j);
      }
    }
    for (const k of Object.keys(this.kv)) {
      if (!k.startsWith('auto:')) continue;
      const rec = this.getJSON(k, null);
      if (rec && rec.nb_pid === pid && !rec.film_key) {
        rec.film_key = filmKey;
        this.saveAuto(rec);
      }
    }
  }

  async applyExtractResult(pid, result, error, retried = false) {
    const clone = (v) => (v ? JSON.parse(JSON.stringify(v)) : null);
    // 1) Panel still open (same panel, or a successor panel carrying
    //    nb_pid, e.g. after stream analysis): update it in place.
    let pending = this.getPending(pid);
    if (!pending) {
      for (const k of Object.keys(this.kv)) {
        if (!k.startsWith('opt:')) continue;
        const cand = this.getJSON(k, null);
        if (cand && cand.nb_pid === pid) { pending = this.getPending(cand.id); break; }
      }
    }
    if (pending) {
      if (result) {
        pending.film_key = result.film_key;
        pending.meta = clone(result.meta);
        pending.meta_status = 'ok';
        pending.meta_error = '';
        if (pending.name_source !== 'manual' && result.meta && result.meta.filename) {
          const s = sanitizeAutoFilename(result.meta.filename);
          pending.custom_name = s.name;
          pending.name_truncated = s.truncated;
        }
        if (pending.name_source !== 'manual' && result.meta && result.meta.title) {
          pending.title = String(result.meta.title).slice(0, 180);
        }
      } else {
        pending.meta_status = 'failed';
        pending.meta_error = error;
      }
      this.savePending(pending);
      await this.editOptPanel(pending);
      if (result && result.film_key) {
        await this.checkDuplicatePanel(pending.id)
          .catch((e) => console.error('dup check', e));
      }
      return;
    }
    // 2) Probe in flight: carry the metadata to the eventual job/panel.
    for (const probe of this.probes.values()) {
      if (probe.nb_pid !== pid) continue;
      if (result) {
        probe.film_key = result.film_key;
        probe.meta = clone(result.meta);
        probe.meta_status = 'ok';
        probe.meta_error = '';
        if (probe.name_source !== 'manual' && result.meta && result.meta.filename && !probe.custom_name) {
          const s = sanitizeAutoFilename(result.meta.filename);
          probe.custom_name = s.name;
          probe.name_truncated = s.truncated;
        }
      } else {
        probe.meta_status = 'failed';
        probe.meta_error = error;
      }
      this.saveProbe(probe);
      return;
    }
    // 3) Download already started (or finished): the auto name is
    //    NOT lost. It lands on the job + automation record right
    //    away; the runner picks it up from the heartbeat response
    //    and applies it before processing/final upload (it also
    //    waits a bounded time at that gate while extraction is
    //    still running). If outputs were already sent with the
    //    default name, lateNameCorrection fixes captions, the
    //    direct-link manifest/message and the record in place --
    //    never a re-download, never a re-encode. A manual name
    //    always wins and is never overwritten.
    const auto = result && result.meta && result.meta.filename
      ? sanitizeAutoFilename(result.meta.filename) : null;
    let found = false;
    let chatId = null;
    const touchedRecs = [];
    for (const j of this.jobs.values()) {
      if (j.nb_pid !== pid) continue;
      found = true;
      chatId = j.chat_id;
      if (result) {
        j.film_key = result.film_key;
        j.meta = clone(result.meta);
        j.meta_status = 'ok';
        j.meta_error = '';
        if (auto && j.name_source !== 'manual') {
          j.custom_name = auto.name;
          j.name_truncated = auto.truncated;
          if (result.meta.title) j.title = String(result.meta.title).slice(0, 180);
        }
      } else {
        j.meta_status = 'failed';
        j.meta_error = error;
      }
      this.saveJob(j);
    }
    for (const k of Object.keys(this.kv)) {
      if (!k.startsWith('auto:')) continue;
      const rec = this.getJSON(k, null);
      if (!rec || rec.nb_pid !== pid) continue;
      found = true;
      chatId = rec.chatId;
      if (result) {
        rec.film_key = result.film_key;
        rec.meta = clone(result.meta);
        rec.meta_status = 'ok';
        rec.meta_error = '';
        if (auto && rec.name_source !== 'manual') {
          rec.custom_name = auto.name;
          rec.name_truncated = auto.truncated;
          if (result.meta.title) rec.title = String(result.meta.title).slice(0, 180);
          if (rec.job_spec) {
            rec.job_spec.custom_name = auto.name;
            if (result.meta.title) rec.job_spec.title = String(result.meta.title).slice(0, 180);
          }
        }
      } else {
        rec.meta_status = 'failed';
        rec.meta_error = error;
      }
      this.saveAuto(rec);
      touchedRecs.push(rec);
    }
    // Outputs already sent under the default name: correct them in
    // place (captions / direct manifest+message / record).
    if (result && auto) {
      for (const rec of touchedRecs) {
        if (rec.name_source === 'manual') continue;
        await this.lateNameCorrection(rec, auto)
          .catch((e) => console.error('late name correction', e && e.message));
      }
    }
    // Extraction landed after download+automation finished: re-send
    // the draft so meta/cover (or the captcha state) merge into the
    // preview already waiting in the post-maker. Post-maker dedupes
    // by job_id and fills empty fields only.
    for (const rec of touchedRecs) {
      if (rec.status !== 'done' || !rec.links) continue;
      await this.postDraft(rec).catch((e) =>
        console.error('late draft re-post', e && e.message));
    }
    if (error && found && chatId) {
      // Final failure: default name stays, Persian diagnostic on the
      // status message (runner footer via heartbeat while active;
      // final progress message here when already settled), and the
      // preview still completes via the draft meta_status=failed.
      for (const rec of touchedRecs) {
        if (rec.prog_msg_id && ['done', 'error'].includes(rec.status)) {
          await this.updateProgMessage(rec, {
            header: rec.status === 'done'
              ? '✅🎉 <b>هر چهار خروجی آماده شد</b>' : '❌ <b>کار کامل نشد</b>',
          }).catch(() => {});
        }
      }
      await tg(this.env, 'sendMessage', {
        chat_id: chatId, parse_mode: 'HTML',
        text: `⚠️ استخراج اطلاعات NaughtyBlog ناموفق بود (<code>${escHtml(error)}</code>)؛ ` +
          'اسم پیش‌فرض ماند و دانلود فیلم ادامه دارد. ' +
          'پیش‌نمایش توی ربات پست‌ساز با لینک‌ها کامل می‌شود و دکمه‌ی «🔁 تلاش دوباره خواندن ناتی‌بلاگ» توی همون پیش‌نمایش هست.',
      }).catch(() => {});
    }
    if (!found) {
      // Extraction was dispatched in parallel with the panel send;
      // a cache hit can land before the panel is saved. Retry the
      // lookup briefly before assuming Carter cancelled.
      if (!retried) {
        await new Promise((r) => setTimeout(r, 1500));
        return this.applyExtractResult(pid, result, error, true);
      }
      // Neither panel/probe/job/record: Carter cancelled; drop silently.
    }
  }

  // Meta arrived after some/all outputs were already sent under
  // the default (torrent) name. Telegram cannot rename a sent
  // file, so correct everything that CAN be corrected without a
  // re-download or re-encode: captions of screenshot/teaser/video
  // in Carter's chat, the direct-link manifest name + its message
  // (and the archive copy of that message), outputs.title and the
  // progress message. Archive media captions stay empty by design
  // and main-bot links keep working (old direct URL stays valid).
  async lateNameCorrection(rec, auto) {
    const o = rec.outputs || {};
    const stem = auto.name.replace(/\.mp4$/i, '');
    const oldTitle = o.sent_title || o.title || '';
    if (!oldTitle || oldTitle === stem) return { corrected: false };
    if (!o.video_msg_id && !o.screenshot_msg_id && !o.teaser_msg_id && !o.direct_url) {
      return { corrected: false };
    }
    const cap = (t) => escHtml(t);
    if (o.screenshot_msg_id) {
      const stored = o.screenshot_caption || '';
      const caption = stored && stored.includes(cap(oldTitle))
        ? stored.split(cap(oldTitle)).join(cap(stem))
        : `🖼️ <b>${cap(stem)}</b>`;
      await tg(this.env, 'editMessageCaption', {
        chat_id: rec.chatId, message_id: o.screenshot_msg_id,
        parse_mode: 'HTML', caption,
      }).catch(() => {});
      o.screenshot_caption = caption;
    }
    if (o.teaser_msg_id) {
      await tg(this.env, 'editMessageCaption', {
        chat_id: rec.chatId, message_id: o.teaser_msg_id,
        parse_mode: 'HTML', caption: `🎞️ <b>تیزر ${cap(stem)}</b>`,
      }).catch(() => {});
    }
    if (o.video_msg_id) {
      await tg(this.env, 'editMessageCaption', {
        chat_id: rec.chatId, message_id: o.video_msg_id,
        parse_mode: 'HTML', caption: `🎬 <b>${cap(stem)}</b>`,
        reply_markup: { inline_keyboard: [[
          { text: '✏️ تغییر کپشن', callback_data: 'rename_post' }]] },
      }).catch(() => {});
    }
    let directRenamed = false;
    if (/^https:\/\//.test(o.direct_url || '')) {
      const renamed = await this.renameDirectManifest(o.direct_url, auto.name)
        .catch(() => null);
      if (renamed) {
        o.direct_url = renamed;
        directRenamed = true;
        const text = '🔗 <b>لینک دانلود مستقیم فیلم آماده شد!</b>\n\n' +
          `📄 <code>${cap(auto.name)}</code>\n\n<code>${cap(renamed)}</code>`;
        const markup = { inline_keyboard: [[
          { text: '⬇️ دانلود مستقیم', url: renamed }]] };
        if (o.direct_msg_id) {
          await tg(this.env, 'editMessageText', {
            chat_id: rec.chatId, message_id: o.direct_msg_id,
            parse_mode: 'HTML', link_preview_options: { is_disabled: true },
            text, reply_markup: markup,
          }).catch(() => {});
        }
        const archiveChat = Number(this.env.ARCHIVE_CHAT || -1005612062492);
        if (rec.archive && rec.archive.direct) {
          await tg(this.env, 'editMessageText', {
            chat_id: archiveChat, message_id: rec.archive.direct,
            parse_mode: 'HTML', link_preview_options: { is_disabled: true },
            text, reply_markup: markup,
          }).catch(() => {});
        }
      }
    }
    o.title = stem;
    o.sent_title = stem;
    rec.outputs = o;
    rec.title = (rec.meta && rec.meta.title) || stem;
    this.saveAuto(rec);
    if (rec.prog_msg_id && ['done', 'error', 'pending', 'running'].includes(rec.status)) {
      await this.updateProgMessage(rec, {
        header: rec.status === 'done'
          ? '✅🎉 <b>هر چهار خروجی آماده شد</b>' : '',
        footer: rec.status === 'done'
          ? '\n🤖 اتوماسیون جانفدا هم کامل شد؛ پیش‌نمایش توی ربات پست‌ساز آماده‌ست 😈' : '',
      }).catch(() => {});
    }
    if (o.video_msg_id && rec.name_late_notified !== auto.name) {
      rec.name_late_notified = auto.name;
      this.saveAuto(rec);
      await tg(this.env, 'sendMessage', {
        chat_id: rec.chatId, parse_mode: 'HTML',
        text: '✏️ <b>اسم خودکار NaughtyBlog رسید</b> و روی کپشن‌ها' +
          (directRenamed ? '، لینک مستقیم' : '') +
          ' و رکورد اتوماسیون نشست:\n' +
          `<code>${cap(auto.name)}</code>\n` +
          'فیلم قبل از رسیدن اطلاعات ارسال شده بود و تلگرام اسم داخلی فایل ارسال‌شده را عوض نمی‌کند؛ ' +
          'برای همین فیلم دوباره دانلود/انکد نشد. پیش‌نمایش پست‌ساز با اطلاعات درست کامل است 😈',
      }).catch(() => {});
    }
    return { corrected: true, directRenamed };
  }

  // Rename only the direct-link manifest's stored filename: fetch
  // the small manifest JSON, change m.n, upload a fresh manifest to
  // the store channel and rebuild the signed URL. Chunk parts (the
  // film itself) are untouched; the old URL keeps working.
  async renameDirectManifest(directUrl, newName) {
    const store = this.env.STORE_CHAT;
    if (!store) return null;
    const u = new URL(directUrl);
    const seg = u.pathname.split('/').slice(2); // dl/<exp>/<sig>/<mfid>/<mp64>/<name>
    const [expS, , mfid] = seg;
    const exp = Number(expS);
    if (!exp || !mfid) return null;
    const gf = await tg(this.env, 'getFile', { file_id: mfid });
    if (!gf.ok || !gf.result || !gf.result.file_path) return null;
    const mr = await fetch(
      `https://api.telegram.org/file/bot${this.env.BOT_TOKEN}/${gf.result.file_path}`);
    if (!mr.ok) return null;
    const manifest = await mr.json().catch(() => null);
    if (!manifest || !Array.isArray(manifest.p)) return null;
    if (manifest.n === newName) return dlPublicUrl(directUrl);
    manifest.n = newName;
    const form = new FormData();
    form.append('chat_id', String(store));
    form.append('disable_notification', 'true');
    form.append('disable_content_type_detection', 'true');
    form.append('document', new Blob([JSON.stringify(manifest)],
      { type: 'application/json' }), 'manifest.json');
    const up = await fetch(`https://api.telegram.org/bot${this.env.BOT_TOKEN}/sendDocument`,
      { method: 'POST', body: form });
    const uj = await up.json().catch(() => null);
    const newMfid = uj && uj.ok && uj.result && uj.result.document
      ? uj.result.document.file_id : '';
    if (!newMfid) return null;
    const gf2 = await tg(this.env, 'getFile', { file_id: newMfid });
    if (!gf2.ok || !gf2.result || !gf2.result.file_path) return null;
    const mp64 = b64urlEncode(gf2.result.file_path);
    const sig = await dlSig(this.env, newMfid, exp);
    return `${DL_PUBLIC_BASE}/dl/${exp}/${sig}/${newMfid}/${mp64}/${encodeURIComponent(newName)}`;
  }

  // Draft payload for the post-maker. meta_status/meta_error always
  // ride along for NB jobs so the preview can show waiting/captcha
  // state instead of guessing.
  async postDraft(rec) {
    const draft = buildDraftPayload(rec);
    return this.internalCall(
      this.env.POST_BOT,
      this.env.POST_BOT_URL || 'https://janfada-post-bot.r-danger7.workers.dev',
      '/internal/draft',
      draft);
  }

  // ---- Per-output buttons: resend a ready output, or rebuild only
  // the missing one from the stored film (never re-download). ----
  async sendDirectLinkMessage(rec) {
    const o = rec.outputs || {};
    const directUrl = dlPublicUrl(o.direct_url || '');
    return tg(this.env, 'sendMessage', {
      chat_id: rec.chatId, parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      text: '🔗 <b>لینک دانلود مستقیم فیلم آماده شد!</b>\n\n' +
        (o.title ? `📄 <code>${escHtml(o.title)}</code>\n\n` : '') +
        `<code>${escHtml(directUrl)}</code>`,
      reply_markup: { inline_keyboard: [[
        { text: '⬇️ دانلود مستقیم', url: directUrl },
      ]] },
    }).catch((e) => ({ ok: false, description: String(e && e.message ? e.message : e) }));
  }

  // direct_url stored but its message never landed: rebuild the
  // message, persist its id, continue. Idempotent.
  async healDirectMessage(rec) {
    rec.outputs = rec.outputs || {};
    if (rec.outputs.direct_msg_id) return { ok: true, message_id: rec.outputs.direct_msg_id };
    const r = await this.sendDirectLinkMessage(rec);
    if (!r.ok || !r.result || !r.result.message_id) {
      return { ok: false, error: r.description || 'خطای تلگرام' };
    }
    rec.outputs.direct_msg_id = r.result.message_id;
    this.saveAuto(rec);
    return { ok: true, message_id: r.result.message_id };
  }

  async resendOutput(rec, key) {
    const o = rec.outputs || {};
    const def = OUTPUT_DEFS.find((d) => d.key === key);
    if (key === 'direct') return this.sendDirectLinkMessage(rec);
    const caption = `${def.emoji} <b>${escHtml(o.title || '')}</b>`;
    let r = null;
    if (o[def.file]) {
      r = key === 'screenshot'
        ? await tg(this.env, 'sendPhoto', { chat_id: rec.chatId, photo: o[def.file], caption, parse_mode: 'HTML' })
        : await tg(this.env, 'sendVideo', { chat_id: rec.chatId, video: o[def.file], caption, parse_mode: 'HTML', supports_streaming: true });
      if (r.ok) return r;
    }
    if (o[def.msg]) {
      const c = await tg(this.env, 'copyMessage', {
        chat_id: rec.chatId, from_chat_id: rec.chatId, message_id: o[def.msg],
      });
      if (c.ok) return c;
      return r && !r.ok ? r : c;
    }
    return r || { ok: false, description: 'خروجی ذخیره‌شده‌ای نیست' };
  }

  // Old records have video_msg_id but no file_id. Bot API has no
  // getMessage; forwardMessage returns the full Message (with
  // file_id). Forward to the store channel, extract, delete the copy.
  async ensureVideoFileId(rec) {
    const o = rec.outputs || {};
    if (o.video_file_id) return { ok: true, file_id: o.video_file_id };
    const store = Number(this.env.STORE_CHAT || 0);
    if (!o.video_msg_id || !store) {
      return { ok: false, error: 'file_id فیلم ذخیره نشده و کانال ذخیره‌سازی (STORE_CHAT) برای استخراج آن تنظیم نیست.' };
    }
    const fwd = await tg(this.env, 'forwardMessage', {
      chat_id: store, from_chat_id: rec.chatId, message_id: o.video_msg_id,
    });
    const fid = fwd.ok && fwd.result
      ? ((fwd.result.video && fwd.result.video.file_id) ||
         (fwd.result.document && fwd.result.document.file_id) || '')
      : '';
    if (fwd.ok && fwd.result && fwd.result.message_id) {
      await tg(this.env, 'deleteMessage', { chat_id: store, message_id: fwd.result.message_id }).catch(() => {});
    }
    if (!fid) {
      return { ok: false, error: 'استخراج file_id فیلم از پیام ذخیره‌شده ناموفق بود: ' + (fwd.description || 'پیام فیلم پیدا نشد (شاید حذف شده باشد)') };
    }
    o.video_file_id = fid;
    const fsize = Math.floor(Number(
      (fwd.result.video && fwd.result.video.file_size) ||
      (fwd.result.document && fwd.result.document.file_size) || 0));
    if (fsize > 0 && !o.video_size) o.video_size = fsize; const fdur = Math.round(Number(fwd.result.video && fwd.result.video.duration) || 0); if (fdur > 0 && !o.video_duration) o.video_duration = fdur;
    rec.outputs = o;
    this.saveAuto(rec);
    return { ok: true, file_id: fid };
  }

  findAutoByFixJob(fixJobId) {
    for (const k of Object.keys(this.kv)) {
      if (!k.startsWith('auto:')) continue;
      const rec = this.getJSON(k, null);
      if (rec && rec.fix && rec.fix.job_id === fixJobId) return rec;
    }
    return null;
  }

  outputsComplete(rec) {
    const o = rec.outputs || {};
    return !!(o.screenshot_msg_id && o.teaser_msg_id && o.video_msg_id &&
      /^https:\/\//.test(o.direct_url || ''));
  }

  async finishFixOutput(job, outputs, prog = null) {
    if(job.fix_for&&this.loadAuto(job.fix_for)?.status==='cancelled')return;
    const rec = (job.fix_for && this.loadAuto(job.fix_for)) || this.findAutoByFixJob(job.id);
    if (!rec) return;
    this.mergeProg(rec, prog, outputs);
    const def = OUTPUT_DEFS.find((d) => d.key === (job.fix_key || (outputs && outputs.fix_key)));
    if (def) {
      rec.prog = rec.prog || initialProgState(null, null, '');
      rec.prog[def.key] = { state: 'done', pct: 100, stage: '' };
    }
    if (rec.fix && rec.fix.job_id === job.id) rec.fix = null;
    this.saveAuto(rec);
    const queued = Array.isArray(rec.fix_queue) && rec.fix_queue.length > 0;
    if (!queued) {
      await tg(this.env, 'sendMessage', {
        chat_id: rec.chatId, parse_mode: 'HTML',
        text: `✅ <b>خروجی «${def ? def.label : ''}» جدا ساخته و ارسال شد</b> (بدون دانلود دوباره فیلم)\n` +
          '📤 بقیه خروجی‌ها را هم جدا می‌توانی بگیری:',
        reply_markup: { inline_keyboard: progressButtons(rec) },
      }).catch(() => {});
      await this.updateProgMessage(rec, {
        header: this.outputsComplete(rec) ? '✅🎉 <b>هر چهار خروجی آماده شد</b>' : '🔧 <b>یک خروجی ساخته شد</b>',
      });
    }
    if (queued) { await this.startNextFix(rec); return; }
    if (rec.status !== 'done' && rec.status !== 'running' &&
        rec.status !== 'awaiting_outputs' && rec.status !== 'retrying' && this.outputsComplete(rec)) {
      if (String(rec.chatId) === String(this.env.ADMIN_ID || '')) {
        rec.status = 'pending'; this.saveAuto(rec);
        this.state.waitUntil(this.runAutomation(rec).catch((e) => console.error('automation', e)));
      } else {
        rec.status = 'done'; this.saveAuto(rec);
      }
    }
  }

  async failFixOutput(job, error, prog = null) {
    if(job.fix_for&&this.loadAuto(job.fix_for)?.status==='cancelled')return;
    const rec = (job.fix_for && this.loadAuto(job.fix_for)) || this.findAutoByFixJob(job.id);
    if (!rec) return;
    this.mergeProg(rec, prog, null);
    const def = OUTPUT_DEFS.find((d) => d.key === job.fix_key);
    if (def) {
      rec.prog = rec.prog || initialProgState(null, null, '');
      rec.prog[def.key] = { state: 'error', pct: null, stage: '' };
    }
    if (rec.fix && rec.fix.job_id === job.id) rec.fix = null;
    rec.status = 'error';
    rec.error = String(error || 'نامشخص').slice(0, 500);
    this.saveAuto(rec);
    await tg(this.env, 'sendMessage', {
      chat_id: rec.chatId, parse_mode: 'HTML',
      text: `⚠️ <b>ساخت دوباره خروجی «${def ? def.label : ''}» ناموفق بود</b> (فیلم دوباره دانلود نشد)\n` +
        `🔍 خطا: <code>${escHtml(String(error || 'نامشخص').slice(0, 300))}</code>\n` +
        '📤 می‌توانی دوباره همان دکمه را بزنی یا بقیه خروجی‌ها را جدا بگیری:',
      reply_markup: { inline_keyboard: progressButtons(rec) },
    }).catch(() => {});
    await this.updateProgMessage(rec, {
      header: '❌ <b>یک خروجی کامل نشد</b>',
      footer: `\n🔍 خطا: <code>${escHtml(rec.error.slice(0, 300))}</code>`,
    });
    if (Array.isArray(rec.fix_queue) && rec.fix_queue.length) await this.startNextFix(rec);
  }

  // Start rebuilding ONE missing output from the stored film.
  // Returns {ok} / {already} / {error}. Never downloads the source.
  async startFixOutput(rec,key){this.linkLocks??=new Set();if(this.linkLocks.has(rec.jobId))return {already:true,key};if(this.loadAuto(rec.jobId)?.status==='cancelled')return {error:'لغو شده'};this.linkLocks.add(rec.jobId);try{return await this.startFixLocked(rec,key)}finally{this.linkLocks.delete(rec.jobId)}} async startFixLocked(rec,key){
    const def = OUTPUT_DEFS.find((d) => d.key === key);
    const o = rec.outputs || {};
    if (rec.fix && this.jobs.get(rec.fix.job_id)) {
      return { already: true, key: rec.fix.key };
    }
    const vf = await this.ensureVideoFileId(rec);
    if (!vf.ok) return { error: vf.error };
    let msgId = rec.prog_msg_id || 0;
    if (!msgId) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: rec.chatId, parse_mode: 'HTML',
        text: `🔧 <b>در حال ساخت دوباره «${def.label}»</b> از روی فیلم ذخیره‌شده...\n` +
          'فیلم از تورنت دوباره دانلود نمی‌شود؛ فقط همین خروجی ساخته می‌شود.',
      }).catch(() => null);
      msgId = statusMsg && statusMsg.result ? statusMsg.result.message_id : 0;
      if (msgId) rec.prog_msg_id = msgId;
    }
    const j = this.addJob({
      kind: 'fixout', chat_id: rec.chatId, msg_id: msgId,
      title: o.title || rec.title || rec.jobId,
      fix_for: rec.jobId, fix_key: key, video_file_id: vf.file_id,
      prev_outputs: { ...o },
    });
    rec.fix = { key, job_id: j.id, started: Date.now() };
    rec.prog = rec.prog || initialProgState(null, null, '');
    rec.prog[key] = { state: 'active', pct: null, stage: 'در حال ساخت دوباره از فیلم ذخیره‌شده' };
    j.prog = JSON.parse(JSON.stringify(rec.prog));
    this.saveJob(j);
    this.saveAuto(rec);
    await this.editProgJob(j, `🔧 <b>ساخت دوباره «${def.label}»</b>`,
      '\nفیلم دوباره دانلود نمی‌شود؛ فقط همین خروجی ساخته می‌شود.');
    await this.tick();
    return { ok: true, job: j };
  }

  // Overall-retry queue: rebuild missing screenshot/teaser/direct
  // one by one from the stored film, then automation. Ready
  // outputs are never touched.
  async startNextFix(rec) {
    rec.fix_queue = Array.isArray(rec.fix_queue) ? rec.fix_queue : [];
    while (rec.fix_queue.length) {
      const key = rec.fix_queue[0];
      if (outputState(rec, key) === 'ready') { rec.fix_queue.shift(); continue; }
      if (outputState(rec, key) === 'healable') {
        rec.fix_queue.shift();
        const healed = await this.healDirectMessage(rec);
        if (!healed.ok) {
          rec.prog = rec.prog || initialProgState(null, null, '');
          rec.prog.direct = { state: 'warn', pct: null, stage: 'لینک آماده‌ست؛ پیامش ساخته نشد' };
          this.saveAuto(rec);
        }
        continue;
      }
      rec.fix_queue.shift();
      this.saveAuto(rec);
      const r = await this.startFixOutput(rec, key);
      if (r.ok || r.already) return r;
      const def = OUTPUT_DEFS.find((d) => d.key === key);
      await tg(this.env, 'sendMessage', {
        chat_id: rec.chatId, parse_mode: 'HTML',
        text: `⚠️ <b>ساخت دوباره «${def ? def.label : key}» ممکن نشد:</b> ${escHtml(r.error || '')}\nفیلم دوباره دانلود نشد.`,
        reply_markup: { inline_keyboard: progressButtons(rec) },
      }).catch(() => {});
    }
    this.saveAuto(rec);
    await this.updateProgMessage(rec, {
      header: this.outputsComplete(rec) ? '✅🎉 <b>هر چهار خروجی آماده شد</b>' : '🔧 <b>تلاش مجدد تمام شد</b>',
    });
    if (this.outputsComplete(rec) && rec.status !== 'done' && rec.status !== 'running' &&
        String(rec.chatId) === String(this.env.ADMIN_ID || '')) {
      rec.status = 'pending'; this.saveAuto(rec);
      this.state.waitUntil(this.runAutomation(rec).catch((e) => console.error('automation', e)));
    } else if (this.outputsComplete(rec)) {
      rec.status = 'done'; this.saveAuto(rec);
    }
    return { ok: true };
  }

  // Film itself is missing: an explicit tap re-runs the source job,
  // but only for the incomplete outputs (ready screenshot/teaser/
  // direct are carried over and skipped by the runner).
  async dispatchRedownload(rec, onlyKeys) {
    const spec = rec.job_spec;
    if (!spec) return { error: 'مشخصات جاب اصلی ذخیره نشده است.' };
    if (rec.retry_job_id && this.jobs.get(rec.retry_job_id)) return { already: true };
    if (rec.fix && this.jobs.get(rec.fix.job_id)) return { already: true };
    const j = this.addJob({
      kind: spec.kind, chat_id: rec.chatId, msg_id: rec.prog_msg_id || 0,
      url: spec.url || '', torrent_file_id: spec.torrent_file_id || '',
      title: (rec.custom_name && rec.name_source !== 'manual' ? rec.title : spec.title) || rec.title || 'فیلم',
      custom_name: spec.custom_name || rec.custom_name || '',
      cover_file_id: spec.cover_file_id || '', opts: spec.opts || {},
      nb_url: rec.nb_url || '', film_key: rec.film_key || null, meta: rec.meta || null,
      meta_status: rec.meta_status || '', meta_error: rec.meta_error || '',
      name_source: rec.name_source || '', nb_pid: rec.nb_pid || '',
      dup_confirmed: true,
      prev_outputs: { ...(rec.outputs || {}) },
      only_outputs: onlyKeys, retry_for: rec.jobId,
    });
    rec.retry_job_id = j.id;
    rec.attempt = Number(j.attempt) || 1;
    rec.status = 'retrying';
    rec.error = '';
    rec.prog = initialProgState(rec.outputs, onlyKeys, '');
    this.saveAuto(rec);
    await this.updateQueuedMsg(j);
    await this.tick();
    return { ok: true, job: j };
  }

  // «تلاش مجدد کلی»: only incomplete/errored stages.
  async retryAllInternal(rec) {if(rec.status==='cancelled')return 'این کار لغو شده.';
    rec.outputs = rec.outputs || {};
    if (rec.fix && this.jobs.get(rec.fix.job_id)) return '⏳ ساخت خروجی در حال انجامه؛ دوباره لازم نیست بزنی.';
    if (rec.retry_job_id && this.jobs.get(rec.retry_job_id)) return '⏳ تلاش مجدد در حال انجامه؛ دوباره لازم نیست بزنی.';
    if (rec.status === 'running') return 'در حال انجامه ⏳';
    const missing = missingOutputKeys(rec);
    const healable = outputState(rec, 'direct') === 'healable';
    if (!missing.length && !healable) {
      if (rec.status === 'done') return 'قبلاً کامل شده ✅';
      if (String(rec.chatId) === String(this.env.ADMIN_ID || '')) {
        rec.status = 'pending'; this.saveAuto(rec);
        this.state.waitUntil(this.runAutomation(rec).catch((e) => console.error('automation', e)));
        return '🔁 اتوماسیون دوباره شروع شد';
      }
      rec.status = 'done'; this.saveAuto(rec);
      await this.updateProgMessage(rec, { header: '✅🎉 <b>هر چهار خروجی آماده شد</b>' });
      return 'قبلاً کامل شده ✅';
    }
    const filmReady = outputState(rec, 'video') === 'ready';
    if (filmReady) {
      rec.fix_queue = OUTPUT_DEFS.map((d) => d.key)
        .filter((k) => k !== 'video' && outputState(rec, k) !== 'ready');
      rec.status = 'error'; // until queue/automation completes it
      this.saveAuto(rec);
      const labels = rec.fix_queue.map((k) => OUTPUT_DEFS.find((d) => d.key === k).label).join('، ');
      this.state.waitUntil(this.startNextFix(rec).catch((e) => console.error('fix queue', e)));
      return `🔁 فقط مرحله‌های ناقص دوباره ساخته می‌شن: ${labels} (بدون دانلود فیلم)`;
    }
    if (!rec.job_spec) {
      return '⚠️ فیلم ذخیره‌شده و مشخصات جاب اصلی نیست؛ دانلود خودکار شروع نشد. مگنت/لینک را دوباره بفرست.';
    }
    const only = missing.filter((k) => k !== 'video');
    const r = await this.dispatchRedownload(rec, only);
    if (r.already) return '⏳ تلاش مجدد در حال انجامه؛ دوباره لازم نیست بزنی.';
    if (r.error) return '⚠️ ' + r.error;
    const readyLabels = OUTPUT_DEFS.filter((d) => outputState(rec, d.key) === 'ready')
      .map((d) => d.label).join('، ');
    return '🔁 فیلم هنوز گرفته نشده، پس دانلود با تپ خودت از اول شروع شد' +
      (readyLabels ? `؛ خروجی‌های آماده (${readyLabels}) دوباره ساخته نمی‌شن.` : '؛ فقط مرحله‌های ناقص انجام می‌شن.');
  }

  async handleRetryAll(cq, uid, jobId) {
    const answer = (text, alert = false) => tg(this.env, 'answerCallbackQuery', {
      callback_query_id: cq.id, text, show_alert: alert,
    });
    const rec = this.loadAuto(jobId);
    if (!rec) return answer('رکورد این فیلم پیدا نشد.', true);
    if (!this.isAdmin(uid) && String(rec.chatId) !== String(uid)) return answer('⛔ دسترسی ندارید.', true);
    const msg = await this.retryAllInternal(rec);
    return answer(msg, msg.startsWith('⚠️'));
  }

  async handleOutputTap(cq, uid, jobId, key) {if(this.loadAuto(jobId)?.status==='cancelled')return tg(this.env,'answerCallbackQuery',{callback_query_id:cq.id,text:'این کار لغو شده.'});
    const answer = (text, alert = false) => tg(this.env, 'answerCallbackQuery', {
      callback_query_id: cq.id, text, show_alert: alert,
    });
    const rec = this.loadAuto(jobId);
    if (!rec) return answer('رکورد این فیلم پیدا نشد.', true);
    if (!this.isAdmin(uid) && String(rec.chatId) !== String(uid)) return answer('⛔ دسترسی ندارید.', true);
    const def = OUTPUT_DEFS.find((d) => d.key === key);
    if (!def) return answer('خروجی نامعتبر است.', true);
    rec.outputs = rec.outputs || {};
    const o = rec.outputs;
    const state = outputState(rec, key);
    const diag = async (text) => {
      await answer('⚠️ ممکن نیست؛ تشخیص فرستاده شد', true);
      await tg(this.env, 'sendMessage', {
        chat_id: rec.chatId, parse_mode: 'HTML', text,
        reply_markup: { inline_keyboard: progressButtons(rec) },
      }).catch(() => {});
    };

    if (state === 'ready') {
      const r = await this.resendOutput(rec, key);
      if (r.ok) return answer(`${def.emoji} ${def.label} دوباره ارسال شد ✅`);
      return diag(`⚠️ <b>ارسال دوباره «${def.label}» ناموفق بود:</b> <code>${escHtml(r.description || 'خطای تلگرام')}</code>\n` +
        'پیام اصلی شاید حذف شده باشد؛ خروجی‌های دیگر سر جاشونن و فیلم دوباره دانلود نشد.');
    }

    if (state === 'healable') { // direct_url present, message missing
      const healed = await this.healDirectMessage(rec);
      if (!healed.ok) {
        return diag('⚠️ <b>پیام لینک مستقیم نیست؛ ساخت خودکار پیام هم ناموفق بود:</b> ' +
          `<code>${escHtml(healed.error)}</code>\nخود لینک مستقیم ذخیره شده و سالم است؛ فیلم دوباره دانلود نشد.`);
      }
      rec.prog = rec.prog || initialProgState(null, null, '');
      rec.prog.direct = { state: 'done', pct: 100, stage: '' };
      this.saveAuto(rec);
      await answer('🔗 پیام لینک مستقیم ساخته و ارسال شد ✅');
      await this.updateProgMessage(rec, {
        header: this.outputsComplete(rec) ? '✅🎉 <b>هر چهار خروجی آماده شد</b>' : '',
      });
      if (rec.status !== 'done' && rec.status !== 'running' && rec.status !== 'awaiting_outputs' &&
          rec.status !== 'retrying' && String(rec.chatId) === String(this.env.ADMIN_ID || '')) {
        this.state.waitUntil(this.runAutomation(rec).catch((e) => console.error('automation', e)));
      }
      return;
    }

    // Missing output.
    if (outputState(rec, 'video') !== 'ready') {
      // No stored film to rebuild from: explicit tap re-runs the
      // source job for the incomplete outputs only (ready ones
      // are skipped); without a stored spec, never guess.
      if (!rec.job_spec) {
        return diag(`⚠️ <b>«${def.label}» نیست و فیلم ذخیره‌شده‌ای هم برای ساختنش نیست</b> ` +
          '(نه پیام فیلم، نه file_id) و مشخصات جاب اصلی هم ذخیره نشده؛ دانلود خودکار شروع نشد. ' +
          'اگر این خروجی را می‌خواهی، مگنت/لینک را دوباره بفرست. بقیه خروجی‌های آماده از دکمه‌های زیر قابل گرفتن‌اند.');
      }
      const only = missingOutputKeys(rec).filter((k) => k !== 'video');
      const r = await this.dispatchRedownload(rec, only);
      if (r.already) return answer('⏳ تلاش مجدد در حال انجامه؛ دوباره لازم نیست بزنی.');
      if (r.error) return diag('⚠️ ' + escHtml(r.error));
      return answer(`🔁 فیلم هنوز گرفته نشده؛ با تپ خودت دانلود شروع شد و فقط مرحله‌های ناقص انجام می‌شن (خروجی آماده دوباره ساخته نمی‌شه).`);
    }
    if (key === 'video') { // unreachable: video ready handled above
      return answer('🎬 فیلم آماده‌ست ✅');
    }
    if (rec.fix && this.jobs.get(rec.fix.job_id)) {
      const cur = OUTPUT_DEFS.find((d) => d.key === rec.fix.key);
      return answer(`⏳ ساخت «${cur ? cur.label : ''}» در حال انجامه؛ دوباره لازم نیست بزنی.`);
    }
    const r = await this.startFixOutput(rec, key);
    if (r.already) return answer('⏳ ساخت خروجی در حال انجامه؛ دوباره لازم نیست بزنی.');
    if (r.error) {
      return diag(`⚠️ <b>ساخت دوباره «${def.label}» ممکن نشد:</b> ${escHtml(r.error)}\nفیلم دوباره دانلود نشد.`);
    }
    return answer(`🔧 ساخت «${def.label}» شروع شد (بدون دانلود فیلم)`);
  }

  async runAutomation(rec) {
    const archiveChat = Number(this.env.ARCHIVE_CHAT || -1005612062492);
    rec.outputs = rec.outputs || {};
    const o = rec.outputs;
    try {
      if (rec.status === 'done' || rec.status === 'awaiting_outputs' || rec.status === 'retrying') return rec;
      rec.status = 'running'; rec.error = ''; this.saveAuto(rec);
      const missing = [];
      if (!o.screenshot_msg_id) missing.push('اسکرین‌شات');
      if (!o.teaser_msg_id) missing.push('تیزر');
      if (!o.video_msg_id) missing.push('ویدیو');
      // Self-heal: the runner's sendMessage for the direct-link message
      // can fail silently while direct_url itself is valid and stored.
      // Rebuild that message here (same format as the runner) so a
      // retry rescues the stuck record instead of hitting the same
      // gate forever. Idempotent: only when direct_msg_id is absent;
      // archive posts / links already stored are never recreated.
      if (!/^https:\/\//.test(o.direct_url || '')) {
        missing.push('لینک مستقیم نیست');
      } else if (!o.direct_msg_id) {
        const healed = await this.healDirectMessage(rec);
        if (!healed.ok) {
          throw new Error('پیام لینک مستقیم نیست؛ ساخت خودکار پیام لینک مستقیم در ورکر هم ناموفق بود: ' +
            healed.error +
            (missing.length ? '؛ خروجی‌های ناقص دیگر: ' + missing.join('، ') : ''));
        }
      }
      if (missing.length) throw new Error('خروجی ناقص است: ' + missing.join('، '));
      if (!this.env.AUTO_KEY) throw new Error('AUTO_KEY روی ورکر دانلودر تنظیم نشده است.');

      rec.archive = rec.archive || {};
      const steps = [
        ['screenshot', o.screenshot_msg_id, true],
        ['teaser', o.teaser_msg_id, true],
        ['video', o.video_msg_id, true],
        ['direct', o.direct_msg_id, false],
      ];
      if (steps.some(([k]) => !rec.archive[k])) {
        // Preflight: this bot must be admin (post permission) in archive.
        let me = this.getJSON('bot_me', null);
        if (!me) {
          const r = await tg(this.env, 'getMe', {});
          if (!r.ok) throw new Error('getMe ناموفق بود: ' + (r.description || ''));
          me = { id: r.result.id, username: r.result.username };
          this.setJSON('bot_me', me);
        }
        const cm = await tg(this.env, 'getChatMember', { chat_id: archiveChat, user_id: me.id });
        const st = cm.ok && cm.result ? cm.result.status : '';
        if (!cm.ok || (st !== 'administrator' && st !== 'creator') ||
            (cm.result && cm.result.can_post_messages === false)) {
          throw new Error(`ربات دانلودر (@${me.username}) ادمین کانال آرشیو نیست یا اجازه ارسال پست ندارد. ` +
            `آن را به کانال آرشیو (${archiveChat}) اضافه و ادمین کنید، بعد دکمه تلاش دوباره را بزنید.`);
        }
        for (const [k, msgId, isMedia] of steps) {
          if (rec.archive[k]) continue;
          const payload = { chat_id: archiveChat, from_chat_id: rec.chatId, message_id: msgId };
          if (isMedia) payload.caption = '';
          const r = await tg(this.env, 'copyMessage', payload);
          if (!r.ok || !r.result) {
            throw new Error(`کپی ${k} به آرشیو ناموفق بود: ${r.description || 'خطای تلگرام'}`);
          }
          rec.archive[k] = r.result.message_id;
          this.saveAuto(rec);
          if (isMedia && r.result.caption) {
            await tg(this.env, 'editMessageCaption', {
              chat_id: archiveChat, message_id: r.result.message_id, caption: '',
            }).catch(() => {});
          }
        }
      }

      if (!rec.links) {
        const res = await this.internalCall(
          this.env.MAIN_BOT,
          this.env.MAIN_BOT_URL || 'https://janfadaxxx.r-danger7.workers.dev',
          '/internal/links',
          {
            job_id: rec.jobId,
            archive_chat_id: archiveChat,
            archive_ids: {
              screenshot: rec.archive.screenshot,
              teaser: rec.archive.teaser,
              video: rec.archive.video,
            },
            direct_url: dlPublicUrl(o.direct_url || ''),
            title: o.title || '',
          });
        rec.links = res.links;
        this.saveAuto(rec);
      }

      await this.postDraft(rec);

      rec.status = 'done'; this.saveAuto(rec);
      await tg(this.env, 'sendMessage', {
        chat_id: rec.chatId, parse_mode: 'HTML',
        text: '🤖✅ <b>اتوماسیون جانفدا کامل شد</b>\n' +
          (rec.meta
            ? 'هر ۴ خروجی به ترتیب توی کانال آرشیو ثبت شد، لینک‌ها با ربات اصلی ساخته شد و پیش‌نمایش کامل پست با کاور و اطلاعات NaughtyBlog توی ربات پست‌ساز آماده‌ست؛ فقط ویرایش/سانسور و «✅ ثبت» مونده 😈'
            : rec.nb_url && rec.meta_status === 'failed'
              ? 'هر ۴ خروجی و لینک‌ها آماده‌ان و پیش‌نمایش توی ربات پست‌ساز اومده، ولی اطلاعات NaughtyBlog به‌خاطر کپچای سایت خونده نشد؛ توی همون پیش‌نمایش دکمه‌ی «🔁 تلاش دوباره» هست 😈'
              : rec.nb_url
                ? 'هر ۴ خروجی و لینک‌ها آماده‌ان و پیش‌نمایش توی ربات پست‌ساز اومده؛ اطلاعات NaughtyBlog هنوز در راهه و وقتی رسید خودش توی پیش‌نمایش می‌شینه 😈'
                : 'هر ۴ خروجی به ترتیب توی کانال آرشیو ثبت شد، لینک‌ها با ربات اصلی ساخته شد و پیش‌نویس پست توی ربات پست‌ساز آماده‌ست؛ فقط کاور و اطلاعات فیلم مونده 😈') +
          '\n\n📤 هر خروجی را جدا هم می‌توانی بگیری:',
        reply_markup: { inline_keyboard: outputButtons(rec) },
      }).catch(() => {});
      await this.updateProgMessage(rec, {
        header: '✅🎉 <b>هر چهار خروجی آماده شد</b>',
        footer: '\n🤖 اتوماسیون جانفدا هم کامل شد؛ پیش‌نمایش توی ربات پست‌ساز آماده‌ست 😈',
      });
      // Preview is in the publish queue: release the daily queue.
      this.scheduleTick();
      return rec;
    } catch (e) {
      rec.status = 'error';
      rec.error = String(e && e.message ? e.message : e).slice(0, 500);
      this.saveAuto(rec);
      const a = rec.archive || {};
      const lines = [
        '🤖⚠️ <b>اتوماسیون جانفدا کامل نشد</b> (فیلم و خروجی‌ها سر جاشونن؛ دستی هم می‌تونی ادامه بدی)',
        `🔍 خطا: <code>${escHtml(rec.error)}</code>`,
      ];
      if (a.screenshot || a.teaser || a.video || a.direct) {
        lines.push(`🗄 پست‌های آرشیو: اسکرین‌شات <code>${a.screenshot || '—'}</code>، تیزر <code>${a.teaser || '—'}</code>، ویدیو <code>${a.video || '—'}</code>، لینک مستقیم <code>${a.direct || '—'}</code>`);
      }
      if (rec.links) {
        lines.push('🔗 لینک‌های ساخته‌شده:');
        for (const [k, v] of Object.entries(rec.links)) lines.push(`• ${k}: <code>${escHtml(v)}</code>`);
      }
      lines.push('📤 هر خروجی را جدا هم می‌توانی بگیری یا فقط همان را دوباره بسازی (بدون دانلود فیلم):');
      await tg(this.env, 'sendMessage', {
        chat_id: rec.chatId, parse_mode: 'HTML', text: lines.join('\n'),
        reply_markup: { inline_keyboard: missingOutputKeys(rec).length
          ? progressButtons(rec)
          : [
              [{ text: '🔁 تلاش دوباره اتوماسیون', callback_data: 'auto_retry:' + rec.jobId, style: 'primary' }],
              ...outputButtons(rec),
            ] },
      }).catch(() => {});
      await this.updateProgMessage(rec, {
        header: '🤖⚠️ <b>اتوماسیون کامل نشد</b>',
        footer: `\n🔍 خطا: <code>${escHtml(rec.error.slice(0, 300))}</code>`,
      });
      // Automation error is final for this film (manual retry stays
      // on its buttons); it must not lock the daily queue.
      this.scheduleTick();
      return rec;
    }
  }

  maybeStartAutomation(job, outputs, prog = null) {
    if (!job || !outputs) return false;
    if (!['tr', 'st', 'dl'].includes(job.kind)) return false;
    if (String(job.chat_id) !== String(this.env.ADMIN_ID || '')) return false;
    const recId = job.retry_for || job.id;
    let rec = this.loadAuto(recId);
    if (rec && (rec.status === 'done' || rec.status === 'running')) {
      this.mergeProg(rec, prog, outputs);
      this.saveAuto(rec);
      return true;
    }
    if (!rec) {
      rec = { jobId: recId, chatId: job.chat_id, kind: job.kind, archive: {}, links: null, created: Date.now() };
    }
    // Merge into the pre-created record: keep archive posts / links /
    // film_key / meta / progress message already stored; fill gaps.
    rec.chatId = rec.chatId || job.chat_id;
    rec.kind = rec.kind || job.kind;
    rec.archive = rec.archive || {};
    if (!('links' in rec)) rec.links = null;
    if (!rec.prog_msg_id && job.msg_id) rec.prog_msg_id = job.msg_id;
    if (!rec.title && job.title) rec.title = job.title;
    if (!rec.job_spec) rec.job_spec = jobSpecFrom(job);
    for (const f of ['nb_url', 'film_key', 'meta', 'meta_status', 'meta_error', 'name_source', 'nb_pid', 'custom_name', 'name_truncated']) {
      if ((rec[f] === undefined || rec[f] === null || rec[f] === '') && job[f]) rec[f] = job[f];
    }
    this.mergeProg(rec, prog, outputs);
    if (rec.retry_job_id === job.id) rec.retry_job_id = '';
    rec.status = 'pending';
    rec.error = '';
    this.saveAuto(rec);
    this.state.waitUntil((async () => {
      await this.updateProgMessage(rec, {
        header: this.outputsComplete(rec)
          ? '✅🎉 <b>هر چهار خروجی آماده شد</b>'
          : '⚠️ <b>دانلود تمام شد، ولی یک خروجی ناقصه</b>',
        footer: this.outputsComplete(rec)
          ? '\n🤖 اتوماسیون جانفدا در حال ثبت آرشیو و ساخت پیش‌نمایشه…'
          : '\n🔁 با دکمه‌های زیر فقط خروجی ناقص دوباره ساخته می‌شه؛ فیلم دوباره دانلود نمی‌شه.',
      });
      await this.runAutomation(rec);
    })().catch((e) => console.error('automation', e)));
    return true;
  }

  // Non-admin film job finished: no Janfada automation, but the
  // progress message still gets its final 4 lines + retry buttons.
  async finalizeProgDone(job, outputs, prog = null) {
    const recId = (job && (job.retry_for || job.id)) || '';
    const rec = recId ? this.loadAuto(recId) : null;
    if (!rec) return null;
    this.mergeProg(rec, prog, outputs);
    if (rec.retry_job_id === job.id) rec.retry_job_id = '';
    if (!outputs && rec.prog && rec.prog.screenshot && rec.prog.screenshot.state === 'na') {
      // Audio/document download: no film outputs apply.
      rec.status = 'done'; rec.error = ''; this.saveAuto(rec);
      await this.updateProgMessage(rec, {
        header: '✅🎉 <b>دانلود و ارسال با موفقیت انجام شد</b>', buttons: [],
      });
      return rec;
    }
    const complete = this.outputsComplete(rec);
    rec.status = complete ? 'done' : 'error';
    rec.error = complete ? '' : 'خروجی ناقص است: ' +
      missingOutputKeys(rec).map((k) => OUTPUT_DEFS.find((d) => d.key === k).label).join('، ');
    this.saveAuto(rec);
    await this.updateProgMessage(rec, {
      header: complete ? '✅🎉 <b>هر چهار خروجی آماده شد</b>' : '⚠️ <b>دانلود تمام شد، ولی یک خروجی ناقصه</b>',
      footer: complete ? '' : '\n🔁 با دکمه‌های زیر فقط خروجی ناقص دوباره ساخته می‌شه؛ فیلم دوباره دانلود نمی‌شه.',
    });
    return rec;
  }

  // ==================== Runner Hooks ====================
  async handleRunnerHook(request, path) {
    const key = request.headers.get('X-Runner-Key') || '';
    if (!this.env.RUNNER_KEY || key !== this.env.RUNNER_KEY) return json({ error: 'forbidden' }, 403);
    const d = await request.json().catch(() => ({}));
    const id = String(d.id || '');

    // Media probe hooks (YouTube / X)
    if (id.startsWith('p')) {
      const p = this.probes.get(id);
      if (!p) return json({ stop: true });
      if (path === '/hook/start') {
        return json({ job: { id: p.id, kind: p.site === 'st' ? 'sprobe' : 'mprobe', url: p.url, site: p.site }, cookies: this.kv.cookies || '' });
      }
      if (path === '/hook/probe_done') {
        if (d.error || !(d.options || []).length) {
          this.dropProbe(id);
          await tg(this.env, 'editMessageText', {
            chat_id: p.chat_id, message_id: p.msg_id, parse_mode: 'HTML',
            text: `❌ <b>خطا در بررسی لینک:</b>\n<code>${escHtml(d.error || 'کیفیتی پیدا نشد')}</code>`,
          });
          return json({ ok: true });
        }
        p.title = d.title || 'Video';
        p.options = d.options;
        p.duration = d.duration || '';
        this.saveProbe(p);
        if (p.site === 'st') {
          if (p.auto_quality) {
            const want = parseInt(p.auto_quality, 10) || 720;
            const opts = (p.options || []).map((o) => ({
              o, h: parseInt(String(o.label || '').replace(/[^0-9]/g, ''), 10) || 0,
            })).filter((x) => x.h > 0);
            opts.sort((a, b) => {
              const da = a.h <= want ? want - a.h : 10000 + (a.h - want);
              const db = b.h <= want ? want - b.h : 10000 + (b.h - want);
              return da - db;
            });
            const chosen = opts[0]?.o;
            this.dropProbe(id);
            if (!chosen) {
              await tg(this.env, 'editMessageText', {
                chat_id: p.chat_id, message_id: p.msg_id, parse_mode: 'HTML',
                text: '❌ <b>کیفیت قابل دانلودی پیدا نشد.</b>',
              });
              return json({ ok: true });
            }
            await tg(this.env, 'editMessageText', {
              chat_id: p.chat_id, message_id: p.msg_id, parse_mode: 'HTML',
              text: `📡 <b>کیفیت خودکار انتخاب شد:</b> ${escHtml(chosen.label)} — ${escHtml(chosen.size_txt || '')}\n🚀 دانلود شروع می‌شود…`,
            });
            const panel = await this.createOptPanel({
              uid: p.auto_uid || String(this.env.ADMIN_ID || ''), chat_id: p.chat_id,
              kind: 'st', url: p.url,
              title: p.auto_title || p.title || '🎬 فیلم استریم',
              custom_name: p.custom_name || '',
              stream: { ...chosen.spec, label: chosen.label, size_txt: chosen.size_txt || '' },
              ...nbFieldsFrom(p),
            });
            const gate = await this.ensureDupGate(panel);
            if (gate.blocked) {
              await tg(this.env, 'sendMessage', {
                chat_id: p.chat_id, parse_mode: 'HTML',
                text: '⚠️ <b>این فیلم تکراری تشخیص داده شد</b> و دانلود خودکار شروع نشد؛ روی پنل گزینه‌ها می‌توانی خودت تأییدش کنی.',
              });
              return json({ ok: true });
            }
            const ready = this.getPending(panel.id) || panel;
            await this.startFromPanel(ready, ready.uid, p.chat_id, ready.msg_id);
            return json({ ok: true });
          }
          await this.sendStreamOptions(p);
          return json({ ok: true });
        }
        const rows = [];
        for (let i = 0; i < p.options.length; i += 2) {
          const row = [
            { text: p.options[i].btn, callback_data: `ytdl:${id}:${i}`, style: p.options[i].mode === 'audio' ? 'success' : 'primary' },
          ];
          if (p.options[i + 1]) {
            row.push({ text: p.options[i + 1].btn, callback_data: `ytdl:${id}:${i + 1}`, style: p.options[i + 1].mode === 'audio' ? 'success' : 'primary' });
          }
          rows.push(row);
        }
        rows.push([{ text: '❌ لغو دانلود', callback_data: `ytdl:${id}:cancel`, style: 'danger' }]);
        await tg(this.env, 'editMessageText', {
          chat_id: p.chat_id, message_id: p.msg_id, parse_mode: 'HTML',
          text:
            `🎬 <b>${escHtml(p.title)}</b>\n` +
            (d.duration ? `⏱ مدت‌زمان: <code>${escHtml(d.duration)}</code>\n` : '') +
            `\n👇 کیفیت مورد نظر را انتخاب کنید:`,
          reply_markup: { inline_keyboard: rows },
        });
        return json({ ok: true });
      }
      return json({ ok: true });
    }

    const j = this.jobs.get(id);
    if (this.kv['delrec:' + id] || (d.retry_for && this.kv['delrec:' + d.retry_for])) {
      return json({ stop: true, deleted: true });
    }
    // Stale runner generation (job was restarted): every hook from
    // the old attempt is ignored and answered stop, so it exits at
    // its next heartbeat and can never finalize/duplicate outputs.
    // Runners dispatched before attempts existed send no attempt and
    // count as attempt 1.
    if (j && Number(d.attempt || 1) !== (Number(j.attempt) || 1)) {
      return json({ stop: true, stale_attempt: true });
    }
    if (!j) {
      const recForAttempt = this.loadAuto(d.retry_for || id);
      if (recForAttempt && recForAttempt.attempt &&
          Number(d.attempt || 1) !== Number(recForAttempt.attempt)) {
        return json({ stop: true, stale_attempt: true });
      }
      // Retried fix-output hook after the fix job was dropped.
      const fixRec = this.findAutoByFixJob(id);
      if (fixRec && (path === '/hook/done' || path === '/hook/fail')) {
        const fakeJob = { id, fix_for: fixRec.jobId, fix_key: fixRec.fix.key };
        if (path === '/hook/done') await this.finishFixOutput(fakeJob, d.outputs, d.prog);
        else await this.failFixOutput(fakeJob, d.error, d.prog);
        return json({ stop: true });
      }
      if (path === '/hook/fail') {
        // Keep the record: partial outputs + retry buttons live there.
        const rec = this.loadAuto(d.retry_for || id);
        if (rec) {
          await this.finalizeProgError(
            { id, retry_for: d.retry_for || '', chat_id: rec.chatId, msg_id: rec.prog_msg_id, kind: rec.kind, title: rec.title },
            d.error || 'خطای نامشخص', d.prog, d.outputs);
        } else {
          this.cleanupAwaitingAuto(id);
        }
        return json({ stop: true });
      }
      // Done-hook after the job was dropped (/hook/link_done drops
      // film jobs first): merge into the pre-created record and
      // resume automation from its dedupe state.
      if (path === '/hook/done') {
        const recId = d.retry_for || id;
        let rec = this.loadAuto(recId);
        if (!rec && d.outputs && ['tr', 'st', 'dl'].includes(d.kind) &&
            String(d.chat_id) === String(this.env.ADMIN_ID || '')) {
          rec = {
            jobId: recId, chatId: d.chat_id, kind: d.kind, archive: {}, links: null,
            nb_url: d.nb_url || '', film_key: d.film_key || null, meta: d.meta || null,
            outputs: {}, prog_msg_id: d.msg_id || 0, title: (d.outputs && d.outputs.title) || '',
            created: Date.now(),
          };
          this.saveAuto(rec);
        }
        if (rec && rec.status !== 'done' && rec.status !== 'running') {
          const fakeJob = {
            id, retry_for: d.retry_for || '', chat_id: rec.chatId, kind: rec.kind || d.kind,
            msg_id: rec.prog_msg_id || d.msg_id || 0, title: rec.title || '',
            nb_url: d.nb_url || '', film_key: d.film_key || null, meta: d.meta || null,
          };
          if (!this.maybeStartAutomation(fakeJob, d.outputs, d.prog)) {
            await this.finalizeProgDone(fakeJob, d.outputs, d.prog);
          }
        } else if (rec) {
          this.mergeProg(rec, d.prog, d.outputs);
          this.saveAuto(rec);
        }
      }
      return json({ stop: true });
    }

    if (path === '/hook/start') {
      j.status = 'downloading';
      j.phase = 'downloading';
      j.run_id = Number(d.run_id) || 0;
      j.hb = Date.now();
      this.saveJob(j);
      return json({
        job: j,
        cfg: this.cfg[j.kind] || {},
        link_hours: this.cfg.link_hours,
        store: this.env.STORE_CHAT || '',
        cookies: (j.kind === 'yt' || j.kind === 'tw' || j.kind === 'st') ? (this.kv.cookies || '') : '',
      });
    }
    if (path === '/hook/hb') {
      j.hb = Date.now();
      if (d.status) j.status = d.status;
      if (d.phase === 'downloading' || d.phase === 'processing') j.phase = d.phase;
      if (d.prog) j.prog = d.prog;
      this.saveJob(j);
      // Persist progress + partial outputs so a dead runner still
      // leaves an honest final message with retry buttons. The
      // runner already edited the message; no edit from here.
      const rec = this.loadAuto(j.retry_for || j.fix_for || j.id);
      if (rec && (d.prog || d.outputs)) {
        this.mergeProg(rec, d.prog, d.outputs);
        this.saveAuto(rec);
      }
      // Late auto-name channel: if NaughtyBlog metadata landed
      // after Start, the runner learns the final filename (or the
      // final failure) from this heartbeat response and applies it
      // before processing/final upload. Manual name always wins.
      const nb = j.nb_url ? {
        meta_status: j.meta_status || '',
        meta_error: j.meta_error || '',
        name_source: j.name_source || '',
        custom_name: j.name_source === 'manual' ? '' : (j.custom_name || ''),
        title: j.title || '',
        name_truncated: !!j.name_truncated,
      } : null;
      return json(nb ? { stop: false, nb } : { stop: false });
    }
    if (path === '/hook/link_done') {
      if (d.ids && d.exp && d.chat) {
        this.saveLink({ id: j.id, chat: String(d.chat), ids: d.ids, exp: Number(d.exp) * 1000 });
      }
      // Touch the automation record: between link_done (job drop)
      // and done/automation settling, this film still occupies the
      // daily queue (nbQueueBlocker orphan rule, fresh timestamp).
      const autoRec = this.loadAuto(j.retry_for || j.id);
      if (autoRec) this.saveAuto(autoRec);
      // Fix-output jobs must survive link_done: /hook/done still has
      // to merge the rebuilt output into the automation record.
      if (j.kind !== 'fixout') {
        this.dropJob(j.id);
        await this.tick();
      }
      return json({ ok: true });
    }
    if (path === '/hook/done' || path === '/hook/fail') {
      const jobCopy = { ...j };
      this.dropJob(j.id);
      await this.tick();
      if (jobCopy.kind === 'fixout') {
        if (path === '/hook/done') await this.finishFixOutput(jobCopy, d.outputs, d.prog);
        else await this.failFixOutput(jobCopy, d.error, d.prog);
      } else if (path === '/hook/done') {
        try {
          if (!this.maybeStartAutomation(jobCopy, d.outputs, d.prog)) {
            await this.finalizeProgDone(jobCopy, d.outputs, d.prog);
          }
        } catch (e) { console.error('automation start', e); }
      } else {
        await this.finalizeProgError(jobCopy, d.error || 'خطای نامشخص', d.prog, d.outputs);
      }
      return json({ ok: true });
    }
    return json({ ok: true });
  }

  // ==================== GitHub API ====================
  gh(path, init = {}) {
    return fetch(GH_API + path, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.env.GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'tg-dl-bot',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });
  }

  async dispatch(payload) {
    if (!this.env.GH_TOKEN || !this.env.GH_REPO) return { ok: false, error: 'GH_TOKEN یا GH_REPO تنظیم نشده است.' };
    const r = await this.gh(`/repos/${this.env.GH_REPO}/dispatches`, {
      method: 'POST',
      body: JSON.stringify({
        event_type: 'tg_dl_job',
        client_payload: { ...payload, base: this.kv.base || '', dl_base: DL_PUBLIC_BASE },
      }),
    });
    if (r.status === 204) return { ok: true };
    return { ok: false, error: `HTTP ${r.status}: ${(await r.text()).slice(0, 150)}` };
  }
}

// ==================== File -> Link Streaming Server ====================
async function serveDownload(request, env, ctx, url) {
  const seg = url.pathname.split('/').slice(2);
  const [expS, sig, mfid, mp64] = seg;
  const exp = Number(expS);
  if (!exp || !mfid || !mp64 || sig !== (await dlSig(env, mfid, exp))) return plain('❌ لینک نامعتبر است.', 403);
  if (exp < NEVER_SEC && Date.now() / 1000 > exp) return plain('⏳ این لینک منقضی شده است.', 410);

  const budget = { left: SUBREQUEST_BUDGET };
  let m;
  try {
    const r = await tgFile(env, b64urlDecode(mp64), mfid, budget);
    if (!r.ok) throw new Error('manifest ' + r.status);
    m = await r.json();
  } catch (e) {
    return plain('❌ اطلاعات فایل از تلگرام خوانده نشد.\n' + e.message, 502);
  }

  const total = m.s;
  let start = 0, end = total - 1, partial = false;
  const rh = request.headers.get('Range');
  const mm = rh && /^bytes=(\d*)-(\d*)$/.exec(rh.trim());
  if (mm) {
    if (mm[1] === '') start = Math.max(0, total - Number(mm[2]));
    else {
      start = Number(mm[1]);
      if (mm[2] !== '') end = Math.min(Number(mm[2]), total - 1);
    }
    if (start > end || start >= total) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    partial = true;
  }

  const length = end - start + 1;
  const headers = new Headers({
    'Content-Type': mimeFor(m.n),
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(m.n)}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(length),
    'Cache-Control': 'no-store',
  });
  if (partial) headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  if (request.method === 'HEAD') return new Response(null, { status: partial ? 206 : 200, headers });

  const { readable, writable } = new FixedLengthStream(length);
  ctx.waitUntil(pumpChunks(env, m, start, end, writable, budget));
  return new Response(readable, { status: partial ? 206 : 200, headers });
}

async function pumpChunks(env, m, start, end, writable, budget) {
  try {
    let pos = start;
    while (pos <= end) {
      const ci = Math.floor(pos / m.c);
      const [path, fid, csize] = m.p[ci];
      const cStart = ci * m.c;
      const from = pos - cStart;
      const to = Math.min(end - cStart, csize - 1);
      const whole = from === 0 && to === csize - 1;
      if (budget.left < 1) throw new Error('subrequest budget used up');
      const r = await tgFile(env, path, fid, budget, whole ? null : `bytes=${from}-${to}`);
      if (!r.ok) throw new Error(`chunk ${ci}: HTTP ${r.status}`);
      if (whole || r.status === 206) await r.body.pipeTo(writable, { preventClose: true });
      else await sliceInto(r.body, writable, from, to - from + 1);
      pos = cStart + to + 1;
    }
    await writable.close();
  } catch (e) {
    try { await writable.abort(e); } catch {}
  }
}

async function tgFile(env, path, fileId, budget, range) {
  const get = (p) => {
    budget.left--;
    return fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${p}`, range ? { headers: { Range: range } } : {});
  };
  let r = await get(path);
  if ((r.status === 404 || r.status === 400) && budget.left >= 2) {
    budget.left--;
    const j = await tg(env, 'getFile', { file_id: fileId });
    if (!j.ok) throw new Error('getFile failed');
    r = await get(j.result.file_path);
  }
  return r;
}

async function sliceInto(body, writable, skip, len) {
  const reader = body.getReader();
  const writer = writable.getWriter();
  try {
    while (len > 0) {
      const { done, value } = await reader.read();
      if (done) break;
      let chunk = value;
      if (skip > 0) {
        if (chunk.length <= skip) { skip -= chunk.length; continue; }
        chunk = chunk.subarray(skip);
        skip = 0;
      }
      if (chunk.length > len) chunk = chunk.subarray(0, len);
      await writer.write(chunk);
      len -= chunk.length;
    }
  } finally {
    writer.releaseLock();
    reader.cancel().catch(() => {});
  }
}

async function dlSig(env, mfid, exp) {
  const data = new TextEncoder().encode(`dl:${env.BOT_TOKEN}:${mfid}:${exp}`);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}

function b64urlEncode(s) {
  const bytes = new TextEncoder().encode(String(s));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function mimeFor(name) {
  const ext = (String(name).split('.').pop() || '').toLowerCase();
  return ({
    mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime', avi: 'video/x-msvideo',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
    zip: 'application/zip', rar: 'application/vnd.rar', pdf: 'application/pdf', apk: 'application/vnd.android.package-archive',
  })[ext] || 'application/octet-stream';
}

// ==================== Helpers ====================
// Per-output buttons (pure; unit-tested). ready = resend stored
// output; healable = direct_url stored, message missing (rebuild
// message only); missing = rebuild that one output from stored film.
export const OUTPUT_DEFS = [
  { key: 'screenshot', emoji: '📸', label: 'اسکرین‌شات', msg: 'screenshot_msg_id', file: 'screenshot_file_id' },
  { key: 'teaser', emoji: '🎞', label: 'تیزر', msg: 'teaser_msg_id', file: 'teaser_file_id' },
  { key: 'video', emoji: '🎬', label: 'فیلم', msg: 'video_msg_id', file: 'video_file_id' },
  { key: 'direct', emoji: '🔗', label: 'لینک مستقیم', msg: 'direct_msg_id', file: '' },
];

export function outputState(rec, key) {
  const o = (rec && rec.outputs) || {};
  if (key === 'direct') {
    if (!/^https:\/\//.test(o.direct_url || '')) return 'missing';
    return o.direct_msg_id ? 'ready' : 'healable';
  }
  const def = OUTPUT_DEFS.find((d) => d.key === key);
  if (!def) return 'missing';
  return (o[def.msg] || o[def.file]) ? 'ready' : 'missing';
}

export function missingOutputKeys(rec) {
  return OUTPUT_DEFS.filter((d) => outputState(rec, d.key) === 'missing').map((d) => d.key);
}

// Ready outputs keep their separate resend buttons (paired);
// every missing/healable output gets its own explicit retry row.
export function outputButtons(rec) {
  const ready = [];
  const retry = [];
  for (const def of OUTPUT_DEFS) {
    const st = outputState(rec, def.key);
    if (st === 'ready') {
      ready.push({
        text: `✅ ${def.emoji} ${def.label}`,
        callback_data: `out:${rec.jobId}:${def.key}`,
        style: 'success',
      });
    } else {
      retry.push([{
        text: `🔁 تلاش مجدد ${def.label}`,
        callback_data: `out:${rec.jobId}:${def.key}`,
        style: st === 'healable' ? 'primary' : 'danger',
      }]);
    }
  }
  const rows = [];
  for (let i = 0; i < ready.length; i += 2) rows.push(ready.slice(i, i + 2));
  return [...rows, ...retry];
}

// Buttons under the final progress message: ready resends +
// per-output retry + overall retry (incomplete stages only).
export function progressButtons(rec) {
  if(rec.status==='cancelled')return [];
  const rows = outputButtons(rec);
  if(rec.outputs?.video_msg_id&&rec.outputs.screenshot_msg_id&&rec.outputs.teaser_msg_id&&!rec.outputs.direct_url)rows.push([{text:'❌ لغو ساخت لینک و آزادسازی فیلم',callback_data:'stoplink:'+rec.jobId,style:'danger'}]);
  const needsRetry = missingOutputKeys(rec).length > 0 ||
    outputState(rec, 'direct') === 'healable' ||
    (rec.status === 'error' && rec.outputs && outputState(rec, 'video') === 'ready');
  if (needsRetry) {
    rows.push([{
      text: '🔁 تلاش مجدد کلی (فقط مراحل ناقص)',
      callback_data: `outall:${rec.jobId}`,
      style: 'primary',
    }]);
  }
  if (needsRetry || rec.status === 'error') {
    rows.push([{
      text: '🗑 حذف / کنسل این کار',
      callback_data: `delrec:${rec.jobId}`,
      style: 'danger',
    }]);
  }
  return rows;
}

// ---- 4-line progress rendering (pure; unit-tested) ----
// State per output: {state: waiting|active|done|error|warn|na,
// pct: number|null, stage: string}. pct is only ever a real
// measured value; stages without one render text only, no bar.
export function progressBar(pct, length = 12) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round(length * p / 100);
  return '█'.repeat(filled) + '░'.repeat(length - filled);
}

export function initialProgState(prevOutputs, onlyOutputs, fixKey) {
  const rec = { outputs: prevOutputs || {} };
  const only = Array.isArray(onlyOutputs) && onlyOutputs.length ? new Set(onlyOutputs) : null;
  const state = {};
  for (const def of OUTPUT_DEFS) {
    if (outputState(rec, def.key) === 'ready') {
      state[def.key] = { state: 'done', pct: 100, stage: '' };
    } else if (outputState(rec, def.key) === 'healable') {
      state[def.key] = { state: 'warn', pct: null, stage: 'لینک آماده‌ست؛ پیامش نیست' };
    } else if (fixKey && def.key === 'video') {
      state[def.key] = { state: 'done', pct: 100, stage: '' }; // stored film exists
    } else if (only && def.key !== 'video' && !only.has(def.key)) {
      state[def.key] = { state: 'done', pct: 100, stage: '' }; // carried over, skipped
    } else {
      state[def.key] = { state: 'waiting', pct: 0, stage: '' };
    }
  }
  return state;
}

export function progStateFromRec(rec) {
  const state = initialProgState(rec.outputs, null, '');
  const prog = rec.prog || {};
  for (const def of OUTPUT_DEFS) {
    const out = outputState(rec, def.key);
    if (out === 'ready') {
      state[def.key] = { state: 'done', pct: 100, stage: '' };
    } else if (out === 'healable') {
      state[def.key] = { state: 'warn', pct: null, stage: 'لینک آماده‌ست؛ پیامش نیست' };
    } else if (prog[def.key]) {
      state[def.key] = { ...state[def.key], ...prog[def.key] };
      // A stored 'done' without the output itself is stale.
      if (state[def.key].state === 'done') state[def.key] = { state: 'error', pct: null, stage: '' };
    }
  }
  return state;
}

export function markProgError(prog) {
  const state = prog && typeof prog === 'object'
    ? JSON.parse(JSON.stringify(prog))
    : initialProgState(null, null, '');
  let marked = false;
  for (const def of OUTPUT_DEFS) {
    if (!state[def.key]) state[def.key] = { state: 'waiting', pct: 0, stage: '' };
    if (state[def.key].state === 'active') {
      state[def.key] = { state: 'error', pct: null, stage: state[def.key].stage || '' };
      marked = true;
    }
  }
  if (!marked) {
    // Failed before any stage reported (dispatch/watchdog): the
    // film line is the one that never got going.
    const v = state.video;
    if (v.state === 'waiting') state.video = { state: 'error', pct: null, stage: '' };
  }
  return state;
}

export function renderProgressText({ title = '', state = {}, header = '', footer = '', detail = '' } = {}) {
  const lines = [];
  if (header) lines.push(header);
  lines.push(`🎬 <b>${escHtml(String(title || 'فیلم').slice(0, 120))}</b>`);
  lines.push('━━━━━━━━━━━━━━━━━━');
  for (const def of OUTPUT_DEFS) {
    const st = state[def.key] || { state: 'waiting', pct: 0, stage: '' };
    const label = `${def.emoji} ${def.label}:`;
    if (st.state === 'done') {
      lines.push(`${label} ✅ آماده <code>[${progressBar(100)}] 100%</code>`);
    } else if (st.state === 'active' && st.pct !== null && st.pct !== undefined) {
      const pct = Math.max(0, Math.min(100, Number(st.pct) || 0));
      lines.push(`${label} 🔄 ${escHtml(st.stage || 'در حال پردازش')} <code>[${progressBar(pct)}] ${Math.round(pct)}%</code>`);
    } else if (st.state === 'active') {
      lines.push(`${label} 🔄 ${escHtml(st.stage || 'در حال پردازش…')}`);
    } else if (st.state === 'error') {
      lines.push(`${label} ❌ خطا${st.stage ? ` (${escHtml(st.stage)})` : ''}`);
    } else if (st.state === 'warn') {
      lines.push(`${label} ⚠️ ${escHtml(st.stage || 'ناقص')}`);
    } else if (st.state === 'na') {
      lines.push(`${label} ➖ ندارد`);
    } else {
      lines.push(`${label} ⏳ در انتظار <code>[${progressBar(0)}] 0%</code>`);
    }
  }
  if (detail) lines.push(detail);
  if (footer) lines.push(footer.replace(/^\n/, ''));
  return lines.join('\n');
}

function jobSpecFrom(j) {
  if (!j) return null;
  return {
    kind: j.kind, url: j.url || '', torrent_file_id: j.torrent_file_id || '',
    title: j.title || '', custom_name: j.custom_name || '',
    cover_file_id: j.cover_file_id || '', opts: j.opts || {},
  };
}
// Phase 2 intake parser (pure; unit-tested). Finds magnet + NaughtyBlog
// tokens anywhere in the message; an existing '| name' suffix is the
// manual name override. Magnet/NB tokens stop at '|' so 'magnet | name'
// keeps working exactly as before.
export function buildDraftPayload(rec) {
  const o = rec.outputs || {};
  const draft = {
    job_id: rec.jobId,
    links: rec.links,
    // Post title is the film title, never the full auto filename.
    title: (rec.meta && rec.meta.title) || o.title || '',
  };
  if (rec.film_key) draft.film_key = rec.film_key;
  if (rec.nb_url) {
    draft.nb_url = rec.nb_url;
    draft.meta_status = rec.meta ? 'ok' : (rec.meta_status || 'extracting');
    if (rec.meta_error) draft.meta_error = String(rec.meta_error).slice(0, 500);
  }
  if (rec.meta) draft.metadata = rec.meta;
  // Film size (bytes) for the post caption «📦 Size | حجم: 450MB».
  const videoSize = Math.floor(Number(o.video_size) || 0);
  if (videoSize > 0 && videoSize <= 20000000000) draft.file_size = videoSize; const filmSeconds = Math.round(Number(o.video_duration) || Number(o.file_duration) || 0); if (filmSeconds > 0 && filmSeconds <= 604800) draft.file_duration = filmSeconds;
  return draft;
}

export function parseNbMagnetMessage(text) {
  const raw = String(text || '');
  const stripTrail = (t) => t.replace(/[)\]}>"'.,;:!?]+$/, '');
  const magnets = [...raw.matchAll(/magnet:\?[^\s|]+/gi)].map((m) => stripTrail(m[0]));
  const nbUrls = [...raw.matchAll(/https?:\/\/[^\s|]*naughtyblog\.[^\s|]+/gi)].map((m) => stripTrail(m[0]));
  const rest = raw
    .replace(/magnet:\?[^\s|]+/gi, ' ')
    .replace(/https?:\/\/[^\s|]*naughtyblog\.[^\s|]+/gi, ' ');
  let manualName = '';
  const pipe = rest.indexOf('|');
  if (pipe >= 0) manualName = rest.slice(pipe + 1).trim();
  return {
    magnets,
    nbUrls,
    magnet: magnets[0] || '',
    nbUrl: nbUrls[0] || '',
    manualName,
    multiple: magnets.length > 1 || nbUrls.length > 1,
    phase2: magnets.length === 1 && nbUrls.length === 1,
  };
}

// Phase 2 auto filename (pure; unit-tested). Sanitized in the worker so
// the panel shows the exact final name the runner will use: illegal /
// control chars -> '_', spaces collapsed, '@', '&', ',' and '-' kept,
// extension always .mp4, stem capped at 200 chars with an explicit
// truncation flag (never silent).
export function sanitizeAutoFilename(name) {
  let stem = String(name || '').trim()
    .replace(/\.(mp4|mkv|mov|webm|avi|m4v|flv|ts|mpeg|mpg|wmv|rmvb|3gp|txt|zip|rar)$/i, '');
  stem = stem
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[ ._]+|[ ._]+$/g, '');
  if (!stem) stem = 'video';
  const truncated = stem.length > 200;
  if (truncated) stem = stem.slice(0, 200).trimEnd();
  return { name: stem + '.mp4', truncated };
}

// Manual «نام فیلم» follows the same Janfada naming template as
// the auto name: '@Janfadaxxx <name>.mp4'. An existing prefix or
// .mp4 is never duplicated, another extension becomes .mp4,
// illegal filesystem chars are cleaned and the 200-char stem cap
// + truncation flag match the auto path (sanitizeAutoFilename).
export function normalizeManualFilename(input) {
  let stem = String(input || '').trim()
    .replace(/\.(mp4|mkv|mov|webm|avi|m4v|flv|ts|mpeg|mpg|wmv|rmvb|3gp|txt|zip|rar)$/i, '')
    .trim();
  stem = stem.replace(/^@janfadaxxx\b[\s_-]*/i, '').trim();
  return sanitizeAutoFilename(stem ? `@Janfadaxxx ${stem}` : '@Janfadaxxx');
}

// Downloader extraction polling: fast early (typical landing
// ~17-19s), backing off so a queued runner is not hammered.
export function nbPollDelayMs(attempt) {
  const delays = [2000, 2000, 3000, 3000, 4000, 5000, 5000, 6000, 8000, 8000];
  return delays[Math.min(attempt, delays.length - 1)];
}

function magnetTitle(magnet, manualName) {
  if (manualName) return manualName;
  const dn = /[?&]dn=([^&]+)/i.exec(magnet || '');
  if (dn) { try { return decodeURIComponent(dn[1].replace(/\+/g, ' ')); } catch {} }
  return 'Torrent';
}

// NB metadata fields carried across panel -> probe -> job hops.
function nbFieldsFrom(x) {
  if (!x) return {};
  return {
    nb_url: x.nb_url || '',
    film_key: x.film_key || null,
    meta: x.meta || null,
    meta_status: x.meta_status || '',
    meta_error: x.meta_error || '',
    name_source: x.name_source || '',
    name_truncated: !!x.name_truncated,
    nb_pid: x.nb_pid || '',
    dup_status: x.dup_status || '',
    dup_error: x.dup_error || '',
    dup_confirmed: !!x.dup_confirmed,
    dup_film_key: x.dup_film_key || '',
  };
}

function detectMediaSite(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    if (['youtube.com', 'youtu.be', 'youtube-nocookie.com'].some((d) => h === d || h.endsWith('.' + d))) return 'yt';
    if (['twitter.com', 'x.com', 't.co'].some((d) => h === d || h.endsWith('.' + d))) return 'tw';
  } catch {}
  return null;
}

function parseCookies(text) {
  const out = new Map();
  for (let line of String(text || '').replace(/\r/g, '').split('\n')) {
    line = line.trim();
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    let parts = line.split('\t');
    if (parts.length < 7) parts = line.split(/\s+/);
    if (parts.length < 7) continue;
    if (parts.length > 7) parts = [...parts.slice(0, 6), parts.slice(6).join(' ')];
    out.set(`${parts[0]}\t${parts[2]}\t${parts[5]}`, parts.slice(0, 7).join('\t'));
  }
  return out;
}

function cookieSummary(text) {
  const c = parseCookies(text);
  const doms = [...new Set([...c.keys()].map((k) => k.split('\t')[0].replace('#HttpOnly_', '').replace(/^\./, '')))].sort();
  return `${c.size} کوکی (${doms.slice(0, 4).join(', ')})`;
}

function pickMedia(m) {
  const d = m.document || m.video || m.audio || m.animation || m.voice || m.video_note;
  if (d) return { size: d.file_size || 0, name: d.file_name || '' };
  if (m.photo && m.photo.length) return { size: m.photo[m.photo.length - 1].file_size || 0, name: 'photo.jpg' };
  return null;
}
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
function randomHex(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function escHtml(s) { return String(s || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}
function plain(text, status = 200) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}

function isIntakeMediaUrl(raw) {
  // Validate only. Pass the original path, port and signed query to the runner.
  if (!/^https?:\/\/[^/\s?#]+/i.test(raw) || /[\s\\\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (!u.hostname || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    const name = u.hostname.replace(/\.$/, '');
    return u.protocol === 'http:' && name.includes('.') && /^[a-z0-9.-]+$/.test(name)
      && !/(?:^|\.)(?:localhost|local|internal|lan|home|arpa|\d+)$/.test(name);
  } catch { return false; }
}
