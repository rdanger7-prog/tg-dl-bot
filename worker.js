// Telegram All-in-One Downloader & File-to-Link Bot (Cloudflare Workers + GitHub Actions)
//
// Worker Variables & Secrets:
//   BOT_TOKEN   Telegram Bot Token (Secret)
//   ADMIN_ID    Your numeric Telegram user ID (Text)
//   GH_TOKEN    GitHub fine-grained token (Actions: R/W, Contents: R/W) (Secret)
//   GH_REPO     username/repo-name (Text)
//   RUNNER_KEY  Secret key shared with GitHub Actions (Secret)
//   STORE_CHAT  Private storage channel ID (-100...) for File -> Link (Text)

const GH_API = 'https://api.github.com';
const ACTIVE = ['starting', 'downloading', 'uploading'];
const START_TIMEOUT = 15 * 60 * 1000;
const HB_TIMEOUT = 5 * 60 * 1000;
const LINK_MAX = 2000 * 1024 * 1024;
const SUBREQUEST_BUDGET = 46;

const DEFAULT_CFG = {
  dl: { max: 2, threads: 8 },
  tr: { max: 3 },
  link_hours: 24,
};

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
    this.kv = {};
    for (const r of this.sql.exec('SELECT k, v FROM kv').toArray()) this.kv[r.k] = r.v;
    this.jobs = new Map();
    for (const r of this.sql.exec('SELECT j FROM jobs').toArray()) {
      const j = JSON.parse(r.j);
      this.jobs.set(j.id, j);
    }
    this.links = new Map();
    for (const r of this.sql.exec('SELECT l FROM links').toArray()) {
      const l = JSON.parse(r.l);
      this.links.set(l.id, l);
    }
    const saved = this.getJSON('cfg', {});
    this.cfg = {
      dl: { ...DEFAULT_CFG.dl, ...(saved.dl || {}) },
      tr: { ...DEFAULT_CFG.tr, ...(saved.tr || {}) },
      link_hours: Number(saved.link_hours ?? DEFAULT_CFG.link_hours),
    };
  }

  setKV(k, v) { this.kv[k] = v; this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v); }
  getJSON(k, def) { try { return this.kv[k] ? JSON.parse(this.kv[k]) : def; } catch { return def; } }
  setJSON(k, v) { this.setKV(k, JSON.stringify(v)); }
  saveJob(j) { this.jobs.set(j.id, j); this.sql.exec('INSERT OR REPLACE INTO jobs (id, j) VALUES (?, ?)', j.id, JSON.stringify(j)); }
  dropJob(id) { this.jobs.delete(id); this.sql.exec('DELETE FROM jobs WHERE id = ?', id); }
  saveLink(l) { this.links.set(l.id, l); this.sql.exec('INSERT OR REPLACE INTO links (id, l) VALUES (?, ?)', l.id, JSON.stringify(l)); }
  dropLink(id) { this.links.delete(id); this.sql.exec('DELETE FROM links WHERE id = ?', id); }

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
    return new Response('Telegram Downloader & File2Link Bot is running.');
  }

  // ==================== Telegram Updates ====================
  async handleUpdate(upd) {
    const adminId = String(this.env.ADMIN_ID || '');

    if (upd.my_chat_member) {
      const cm = upd.my_chat_member;
      if (cm.chat.type === 'channel' && String(cm.from.id) === adminId) {
        const st = cm.new_chat_member?.status;
        if (st === 'administrator') {
          await tg(this.env, 'sendMessage', {
            chat_id: adminId,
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

      if (uid !== adminId) {
        return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '⛔ فقط ادمین دسترسی دارد.', show_alert: true });
      }

      if (data.startsWith('cancel:')) {
        const id = data.split(':')[1];
        const j = this.jobs.get(id);
        if (!j) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'این کار دیگر فعال نیست.' });
        await this.cancelJob(j);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'لغو شد ✅' });
        await tg(this.env, 'editMessageText', { chat_id: j.chat_id, message_id: j.msg_id, text: '❌ عملیات لغو شد.' });
        return;
      }

      if (data === 'rename_post') {
        this.setJSON('rename_wait', { chat_id: chatId, msg_id: msgId });
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'نام جدید را ارسال کنید ✏️' });
        await tg(this.env, 'sendMessage', {
          chat_id: chatId,
          reply_to_message_id: msgId,
          parse_mode: 'HTML',
          text: '✏️ <b>نام جدید فیلم را بفرستید</b> (برای لغو /cancel بزنید):',
        });
        return;
      }

      await this.handleAdminCallback(cq, chatId, msgId, data);
      return;
    }

    const msg = upd.message;
    if (!msg || !msg.from) return;
    const chatId = msg.chat.id;
    const uid = String(msg.from.id);
    const text = (msg.text || '').trim();

    if (uid !== adminId) {
      await tg(this.env, 'sendMessage', { chat_id: chatId, text: '⛔ این ربات خصوصی است و فقط برای ادمین فعال است.' });
      return;
    }

    const renameWait = this.getJSON('rename_wait', null);
    if (renameWait && text) {
      this.setKV('rename_wait', '');
      if (text === '/cancel') {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ تغییر نام لغو شد.' });
        return;
      }
      const r = await tg(this.env, 'editMessageCaption', {
        chat_id: renameWait.chat_id,
        message_id: renameWait.msg_id,
        parse_mode: 'HTML',
        caption: `🎬 <b>${escHtml(text)}</b>`,
        reply_markup: { inline_keyboard: [[{ text: '✏️ تغییر نام', callback_data: 'rename_post', style: 'primary' }]] },
      });
      await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: r.ok ? '✅ نام فیلم با موفقیت تغییر کرد.' : '❌ خطا در تغییر نام (احتمالاً پیام حذف شده است).',
      });
      return;
    }

    if (text === '/start' || text === '/help') {
      await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          '🚀 <b>سلام! به ربات همه‌کاره دانلودر خوش آمدید.</b>\n\n' +
          '📥 <b>لینک مستقیم به فیلم:</b>\n' +
          '• لینک بفرستید تا دانلود و به‌صورت <b>ویدیو + تامبنیل ۱۵تایی</b> ارسال شود.\n' +
          '• تغییر نام قبل از دانلود: <code>لینک | نام دلخواه.mp4</code>\n\n' +
          '🧲 <b>تورنت به فیلم:</b>\n' +
          '• لینک مگنت (<code>magnet:?...</code>) یا فایل <code>.torrent</code> بفرستید.\n\n' +
          '🔗 <b>تبدیل فایل به لینک مستقیم:</b>\n' +
          `• هر فایلی (تا ۲ گیگابایت) بفرستید یا فوروارد کنید تا لینک مستقیم (${this.cfg.link_hours} ساعته) بگیرید.\n\n` +
          '⚙️ برای تنظیمات دستور /admin را بزنید.',
      });
      return;
    }

    if (text === '/admin' || text === '/panel' || text === '/settings') {
      await this.sendAdminPanel(chatId);
      return;
    }

    // 1. Handle .torrent file
    if (msg.document && (msg.document.file_name || '').toLowerCase().endsWith('.torrent')) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت فایل تورنت در صف...',
        reply_to_message_id: msg.message_id,
      });
      const j = this.addJob({
        kind: 'tr',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        torrent_file_id: msg.document.file_id,
        title: msg.document.file_name.replace(/\.torrent$/i, ''),
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    // 2. Handle File -> Direct Link
    const media = pickMedia(msg);
    if (media) {
      if (!this.env.STORE_CHAT) {
        await tg(this.env, 'sendMessage', {
          chat_id: chatId,
          parse_mode: 'HTML',
          text:
            '🗄 <b>برای تبدیل فایل به لینک، یک کانال خصوصی بسازید:</b>\n' +
            '1. یک کانال خصوصی جدید بسازید و این ربات را ادمینش کنید (با دسترسی ارسال و حذف پیام).\n' +
            '2. ربات آیدی کانال را همین‌جا می‌فرستد.\n' +
            '3. آن آیدی را در کلودفلر با نام <code>STORE_CHAT</code> ذخیره کنید.',
        });
        return;
      }
      if (media.size > LINK_MAX) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ حداکثر حجم برای تبدیل فایل به لینک ۲ گیگابایت است.' });
        return;
      }
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت فایل برای ساخت لینک مستقیم...',
        reply_to_message_id: msg.message_id,
      });
      const j = this.addJob({
        kind: 'tolink',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        rid: msg.message_id,
        title: media.name || 'file',
        custom_name: '',
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    const [rawUrl, ...nameParts] = text.split('|');
    const cleanUrl = (rawUrl || '').trim();
    const customName = nameParts.join('|').trim();

    // 3. Handle Magnet link
    if (/^magnet:\?/i.test(cleanUrl)) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت لینک مگنت در صف...',
        reply_to_message_id: msg.message_id,
      });
      let title = customName || 'Torrent';
      if (!customName) {
        const dn = /[?&]dn=([^&]+)/i.exec(cleanUrl);
        if (dn) { try { title = decodeURIComponent(dn[1].replace(/\+/g, ' ')); } catch {} }
      }
      const j = this.addJob({
        kind: 'tr',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        url: cleanUrl,
        title,
        custom_name: customName,
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    // 4. Handle Direct HTTP(S) link
    if (/^https?:\/\/\S+$/i.test(cleanUrl)) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت لینک مستقیم در صف...',
        reply_to_message_id: msg.message_id,
      });
      let title = customName || 'Direct Download';
      if (!customName) {
        try {
          const u = new URL(cleanUrl);
          title = decodeURIComponent(u.pathname.split('/').pop() || u.hostname);
        } catch {}
      }
      const j = this.addJob({
        kind: 'dl',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        url: cleanUrl,
        title,
        custom_name: customName,
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    await tg(this.env, 'sendMessage', {
      chat_id: chatId,
      text: '❓ لطفاً یک لینک مستقیم، لینک مگنت، فایل .torrent یا هر فایلی (برای دریافت لینک مستقیم) ارسال کنید.',
    });
  }

  // ==================== Vibrant Admin Panel ====================
  panelText() {
    const activeDl = [...this.jobs.values()].filter((j) => j.kind === 'dl' && ACTIVE.includes(j.status)).length;
    const activeTr = [...this.jobs.values()].filter((j) => j.kind === 'tr' && ACTIVE.includes(j.status)).length;
    const activeLk = [...this.jobs.values()].filter((j) => j.kind === 'tolink' && ACTIVE.includes(j.status)).length;
    const queued = [...this.jobs.values()].filter((j) => j.status === 'queued').length;
    return (
      `⚙️ <b>پنل مدیریت پیشرفته ربات</b>\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `🌐 <b>لینک مستقیم:</b>\n` +
      `├ 📥 دانلود همزمان: <code>${this.cfg.dl.max}</code> (فعال: ${activeDl})\n` +
      `└ ⚡ تعداد Thread: <code>${this.cfg.dl.threads}</code> (از ۱ تا ۱۶)\n\n` +
      `🧲 <b>تورنت:</b>\n` +
      `└ 📥 تورنت همزمان: <code>${this.cfg.tr.max}</code> (فعال: ${activeTr})\n\n` +
      `🔗 <b>فایل به لینک مستقیم:</b>\n` +
      `├ ⏳ اعتبار لینک‌ها: <code>${this.cfg.link_hours} ساعت</code> (حذف خودکار)\n` +
      `├ 🗄 کانال ذخیره: ${this.env.STORE_CHAT ? '🟢 متصل' : '🔴 تنظیم نشده'}\n` +
      `└ 🗂 لینک‌های فعال در کانال: <code>${this.links.size}</code> (در حال ساخت: ${activeLk})\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `📋 در صف انتظار: <code>${queued}</code>`
    );
  }

  panelKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: '➖', callback_data: 'cfg:dl_max:-1', style: 'danger' },
          { text: `🌐 همزمان مستقیم: ${this.cfg.dl.max}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:dl_max:1', style: 'success' },
        ],
        [
          { text: '➖', callback_data: 'cfg:dl_threads:-1', style: 'danger' },
          { text: `⚡ تعداد Threads: ${this.cfg.dl.threads}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:dl_threads:1', style: 'success' },
        ],
        [
          { text: '➖', callback_data: 'cfg:tr_max:-1', style: 'danger' },
          { text: `🧲 همزمان تورنت: ${this.cfg.tr.max}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:tr_max:1', style: 'success' },
        ],
        [
          { text: '➖ ۶ ساعت', callback_data: 'cfg:link_hours:-6', style: 'danger' },
          { text: `⏳ انقضای لینک: ${this.cfg.link_hours}h`, callback_data: 'noop', style: 'primary' },
          { text: '➕ ۶ ساعت', callback_data: 'cfg:link_hours:6', style: 'success' },
        ],
        [
          { text: '🔄 بروزرسانی آمار', callback_data: 'panel:refresh', style: 'primary' },
          { text: '🧹 پاکسازی صف‌ها', callback_data: 'panel:clear', style: 'danger' },
        ],
      ],
    };
  }

  async sendAdminPanel(chatId) {
    await tg(this.env, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: this.panelText(),
      reply_markup: this.panelKeyboard(),
    });
  }

  async handleAdminCallback(cq, chatId, msgId, data) {
    if (data === 'noop') return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });

    if (data.startsWith('cfg:')) {
      const [, key, deltaStr] = data.split(':');
      const delta = Number(deltaStr);
      if (key === 'dl_max') this.cfg.dl.max = clamp(this.cfg.dl.max + delta, 1, 5);
      if (key === 'dl_threads') this.cfg.dl.threads = clamp(this.cfg.dl.threads + delta, 1, 16);
      if (key === 'tr_max') this.cfg.tr.max = clamp(this.cfg.tr.max + delta, 1, 10);
      if (key === 'link_hours') this.cfg.link_hours = clamp(this.cfg.link_hours + delta, 1, 168);
      this.setJSON('cfg', this.cfg);
      await this.tick();
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ تنظیمات ذخیره شد' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        text: this.panelText(), reply_markup: this.panelKeyboard(),
      });
      return;
    }

    if (data === 'panel:refresh') {
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🔄 بروزرسانی شد' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        text: this.panelText(), reply_markup: this.panelKeyboard(),
      });
      return;
    }

    if (data === 'panel:clear') {
      for (const j of [...this.jobs.values()]) await this.cancelJob(j);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🧹 همه کارها پاکسازی شدند' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        text: this.panelText(), reply_markup: this.panelKeyboard(),
      });
    }
  }

  // ==================== Job Queue & Auto-Cleanup ====================
  addJob({ kind, chat_id, msg_id, rid = 0, url = '', torrent_file_id = '', title = '', custom_name = '' }) {
    const j = {
      id: randomHex(6), kind, chat_id, msg_id, rid, url, torrent_file_id,
      title: title.slice(0, 180), custom_name: custom_name.slice(0, 180),
      status: 'queued', created: Date.now(), started: 0, hb: Date.now(), run_id: 0,
    };
    this.saveJob(j);
    return j;
  }

  async updateQueuedMsg(j) {
    await tg(this.env, 'editMessageText', {
      chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
      text: `🕒 <b>در صف انتظار...</b>\n📄 <code>${escHtml(j.title)}</code>`,
      reply_markup: { inline_keyboard: [[{ text: '❌ لغو', callback_data: `cancel:${j.id}`, style: 'danger' }]] },
    });
  }

  async cancelJob(j) {
    if (j.run_id && this.env.GH_TOKEN && this.env.GH_REPO) {
      try { await this.gh(`/repos/${this.env.GH_REPO}/actions/runs/${j.run_id}/cancel`, { method: 'POST' }); } catch {}
    }
    this.dropJob(j.id);
    await this.tick();
  }

  async alarm() { await this.tick(); }

  async tick() {
    if (this.ticking) { this.again = true; return this.ticking; }
    this.ticking = (async () => {
      try {
        do { this.again = false; await this.tickOnce(); } while (this.again);
      } finally { this.ticking = null; }
    })();
    return this.ticking;
  }

  async tickOnce() {
    const now = Date.now();

    for (const j of [...this.jobs.values()]) {
      if (!ACTIVE.includes(j.status)) continue;
      if (j.status === 'starting' && now - j.started > START_TIMEOUT) {
        await tg(this.env, 'editMessageText', { chat_id: j.chat_id, message_id: j.msg_id, text: '❌ گیت‌هاب این کار را به موقع شروع نکرد.' });
        this.dropJob(j.id);
      } else if (j.status !== 'starting' && now - (j.hb || now) > HB_TIMEOUT) {
        await tg(this.env, 'editMessageText', { chat_id: j.chat_id, message_id: j.msg_id, text: '❌ ارتباط با سرور گیت‌هاب قطع شد.' });
        this.dropJob(j.id);
      }
    }

    const limits = { dl: this.cfg.dl.max, tr: this.cfg.tr.max, tolink: 3 };
    for (const kind of ['dl', 'tr', 'tolink']) {
      const mine = [...this.jobs.values()].filter((j) => j.kind === kind);
      let active = mine.filter((j) => ACTIVE.includes(j.status)).length;
      const queued = mine.filter((j) => j.status === 'queued').sort((a, b) => a.created - b.created);

      for (const j of queued) {
        if (active >= limits[kind]) break;
        j.status = 'starting';
        j.started = now;
        j.hb = now;
        this.saveJob(j);

        const r = await this.dispatch({ id: j.id, kind: j.kind });
        if (!r.ok) {
          await tg(this.env, 'editMessageText', {
            chat_id: j.chat_id, message_id: j.msg_id, text: `❌ خطا در ارسال به گیت‌هاب:\n${r.error}`,
          });
          this.dropJob(j.id);
          continue;
        }
        await tg(this.env, 'editMessageText', {
          chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
          text: `🚀 <b>در حال آماده‌سازی سرور گیت‌هاب...</b>\n📄 <code>${escHtml(j.title)}</code>`,
          reply_markup: { inline_keyboard: [[{ text: '❌ لغو', callback_data: `cancel:${j.id}`, style: 'danger' }]] },
        });
        active++;
      }
    }

    for (const l of [...this.links.values()]) {
      if (l.exp <= now) {
        const ids = l.ids || [];
        for (let k = 0; k < ids.length; k += 100) {
          await tg(this.env, 'deleteMessages', { chat_id: l.chat, message_ids: ids.slice(k, k + 100) }).catch(() => {});
        }
        this.dropLink(l.id);
      }
    }

    let next = Infinity;
    if ([...this.jobs.values()].some((j) => ACTIVE.includes(j.status) || j.status === 'queued')) {
      next = Math.min(next, now + 30000);
    }
    for (const l of this.links.values()) {
      next = Math.min(next, Math.max(now + 10000, l.exp + 2000));
    }
    if (next !== Infinity) {
      await this.state.storage.setAlarm(next);
    }
  }

  // ==================== Runner Hooks ====================
  async handleRunnerHook(request, path) {
    const key = request.headers.get('X-Runner-Key') || '';
    if (!this.env.RUNNER_KEY || key !== this.env.RUNNER_KEY) return json({ error: 'forbidden' }, 403);
    const d = await request.json().catch(() => ({}));
    const j = this.jobs.get(String(d.id || ''));
    if (!j) return json({ stop: true });

    if (path === '/hook/start') {
      j.status = 'downloading';
      j.run_id = Number(d.run_id) || 0;
      j.hb = Date.now();
      this.saveJob(j);
      return json({
        job: j,
        cfg: this.cfg[j.kind] || {},
        link_hours: this.cfg.link_hours,
        store: this.env.STORE_CHAT || '',
      });
    }
    if (path === '/hook/hb') {
      j.hb = Date.now();
      if (d.status) j.status = d.status;
      this.saveJob(j);
      return json({ stop: false });
    }
    if (path === '/hook/link_done') {
      if (d.ids && d.exp && d.chat) {
        this.saveLink({ id: j.id, chat: String(d.chat), ids: d.ids, exp: Number(d.exp) * 1000 });
      }
      this.dropJob(j.id);
      await this.tick();
      return json({ ok: true });
    }
    if (path === '/hook/done' || path === '/hook/fail') {
      this.dropJob(j.id);
      await this.tick();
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
        client_payload: { ...payload, base: this.kv.base || '' },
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
  if (Date.now() / 1000 > exp) return plain('⏳ این لینک منقضی شده است.', 410);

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
function pickMedia(m) {
  const d = m.document || m.video || m.audio || m.animation || m.voice || m.video_note;
  if (d) return { size: d.file_size || 0, name: d.file_name || '' };
  if (m.photo && m.photo.length) return { size: m.photo[m.photo.length - 1].file_size || 0, name: 'photo.jpg' };
  return null;
}
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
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
ینش کنید (با دسترسی ارسال و حذف پیام).\n' +
            '2. ربات آیدی کانال را همین‌جا می‌فرستد.\n' +
            '3. آن آیدی را در کلودفلر با نام <code>STORE_CHAT</code> ذخیره کنید.',
        });
        return;
      }
      if (media.size > LINK_MAX) {
        await tg(this.env, 'sendMessage', { chat_id: chatId, text: '❌ حداکثر حجم برای تبدیل فایل به لینک ۲ گیگابایت است.' });
        return;
      }
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت فایل برای ساخت لینک مستقیم...',
        reply_to_message_id: msg.message_id,
      });
      const j = this.addJob({
        kind: 'tolink',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        rid: msg.message_id,
        title: media.name || 'file',
        custom_name: (msg.caption || '').trim(),
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    // Parse optional "| custom name"
    const [rawUrl, ...nameParts] = text.split('|');
    const cleanUrl = (rawUrl || '').trim();
    const customName = nameParts.join('|').trim();

    // 3. Handle Magnet link
    if (/^magnet:\?/i.test(cleanUrl)) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت لینک مگنت در صف...',
        reply_to_message_id: msg.message_id,
      });
      let title = customName || 'Torrent';
      if (!customName) {
        const dn = /[?&]dn=([^&]+)/i.exec(cleanUrl);
        if (dn) { try { title = decodeURIComponent(dn[1].replace(/\+/g, ' ')); } catch {} }
      }
      const j = this.addJob({
        kind: 'tr',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        url: cleanUrl,
        title,
        custom_name: customName,
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    // 4. Handle Direct HTTP(S) link
    if (/^https?:\/\/\S+$/i.test(cleanUrl)) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت لینک مستقیم در صف...',
        reply_to_message_id: msg.message_id,
      });
      let title = customName || 'Direct Download';
      if (!customName) {
        try {
          const u = new URL(cleanUrl);
          title = decodeURIComponent(u.pathname.split('/').pop() || u.hostname);
        } catch {}
      }
      const j = this.addJob({
        kind: 'dl',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        url: cleanUrl,
        title,
        custom_name: customName,
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    await tg(this.env, 'sendMessage', {
      chat_id: chatId,
      text: '❓ لطفاً یک لینک مستقیم، لینک مگنت، فایل .torrent یا هر فایلی (برای دریافت لینک مستقیم) ارسال کنید.',
    });
  }

  // ==================== Vibrant Admin Panel ====================
  panelText() {
    const activeDl = [...this.jobs.values()].filter((j) => j.kind === 'dl' && ACTIVE.includes(j.status)).length;
    const activeTr = [...this.jobs.values()].filter((j) => j.kind === 'tr' && ACTIVE.includes(j.status)).length;
    const activeLk = [...this.jobs.values()].filter((j) => j.kind === 'tolink' && ACTIVE.includes(j.status)).length;
    const queued = [...this.jobs.values()].filter((j) => j.status === 'queued').length;
    return (
      `⚙️ <b>پنل مدیریت پیشرفته ربات</b>\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `🌐 <b>لینک مستقیم:</b>\n` +
      `├ 📥 دانلود همزمان: <code>${this.cfg.dl.max}</code> (فعال: ${activeDl})\n` +
      `└ ⚡ تعداد Thread: <code>${this.cfg.dl.threads}</code> (از ۱ تا ۱۶)\n\n` +
      `🧲 <b>تورنت:</b>\n` +
      `└ 📥 تورنت همزمان: <code>${this.cfg.tr.max}</code> (فعال: ${activeTr})\n\n` +
      `🔗 <b>فایل به لینک مستقیم:</b>\n` +
      `├ ⏳ اعتبار لینک‌ها: <code>${this.cfg.link_hours} ساعت</code> (حذف خودکار)\n` +
      `├ 🗄 کانال ذخیره: ${this.env.STORE_CHAT ? '🟢 متصل' : '🔴 تنظیم نشده'}\n` +
      `└ 🗂 لینک‌های فعال در کانال: <code>${this.links.size}</code> (در حال ساخت: ${activeLk})\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `📋 در صف انتظار: <code>${queued}</code>`
    );
  }

  panelKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: '➖', callback_data: 'cfg:dl_max:-1', style: 'danger' },
          { text: `🌐 همزمان مستقیم: ${this.cfg.dl.max}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:dl_max:1', style: 'success' },
        ],
        [
          { text: '➖', callback_data: 'cfg:dl_threads:-1', style: 'danger' },
          { text: `⚡ تعداد Threads: ${this.cfg.dl.threads}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:dl_threads:1', style: 'success' },
        ],
        [
          { text: '➖', callback_data: 'cfg:tr_max:-1', style: 'danger' },
          { text: `🧲 همزمان تورنت: ${this.cfg.tr.max}`, callback_data: 'noop', style: 'primary' },
          { text: '➕', callback_data: 'cfg:tr_max:1', style: 'success' },
        ],
        [
          { text: '➖ ۶ ساعت', callback_data: 'cfg:link_hours:-6', style: 'danger' },
          { text: `⏳ انقضای لینک: ${this.cfg.link_hours}h`, callback_data: 'noop', style: 'primary' },
          { text: '➕ ۶ ساعت', callback_data: 'cfg:link_hours:6', style: 'success' },
        ],
        [
          { text: '🔄 بروزرسانی آمار', callback_data: 'panel:refresh', style: 'primary' },
          { text: '🧹 پاکسازی صف‌ها', callback_data: 'panel:clear', style: 'danger' },
        ],
      ],
    };
  }

  async sendAdminPanel(chatId) {
    await tg(this.env, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text: this.panelText(),
      reply_markup: this.panelKeyboard(),
    });
  }

  async handleAdminCallback(cq, chatId, msgId, data) {
    if (data === 'noop') return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });

    if (data.startsWith('cfg:')) {
      const [, key, deltaStr] = data.split(':');
      const delta = Number(deltaStr);
      if (key === 'dl_max') this.cfg.dl.max = clamp(this.cfg.dl.max + delta, 1, 5);
      if (key === 'dl_threads') this.cfg.dl.threads = clamp(this.cfg.dl.threads + delta, 1, 16);
      if (key === 'tr_max') this.cfg.tr.max = clamp(this.cfg.tr.max + delta, 1, 10);
      if (key === 'link_hours') this.cfg.link_hours = clamp(this.cfg.link_hours + delta, 1, 168);
      this.setJSON('cfg', this.cfg);
      await this.tick();
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ تنظیمات ذخیره شد' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        text: this.panelText(), reply_markup: this.panelKeyboard(),
      });
      return;
    }

    if (data === 'panel:refresh') {
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🔄 بروزرسانی شد' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        text: this.panelText(), reply_markup: this.panelKeyboard(),
      });
      return;
    }

    if (data === 'panel:clear') {
      for (const j of [...this.jobs.values()]) await this.cancelJob(j);
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '🧹 همه کارها پاکسازی شدند' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        text: this.panelText(), reply_markup: this.panelKeyboard(),
      });
    }
  }

  // ==================== Job Queue & Auto-Cleanup ====================
  addJob({ kind, chat_id, msg_id, rid = 0, url = '', torrent_file_id = '', title = '', custom_name = '' }) {
    const j = {
      id: randomHex(6), kind, chat_id, msg_id, rid, url, torrent_file_id,
      title: title.slice(0, 180), custom_name: custom_name.slice(0, 180),
      status: 'queued', created: Date.now(), started: 0, hb: Date.now(), run_id: 0,
    };
    this.saveJob(j);
    return j;
  }

  async updateQueuedMsg(j) {
    await tg(this.env, 'editMessageText', {
      chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
      text: `🕒 <b>در صف انتظار...</b>\n📄 <code>${escHtml(j.title)}</code>`,
      reply_markup: { inline_keyboard: [[{ text: '❌ لغو', callback_data: `cancel:${j.id}`, style: 'danger' }]] },
    });
  }

  async cancelJob(j) {
    if (j.run_id && this.env.GH_TOKEN && this.env.GH_REPO) {
      try { await this.gh(`/repos/${this.env.GH_REPO}/actions/runs/${j.run_id}/cancel`, { method: 'POST' }); } catch {}
    }
    this.dropJob(j.id);
    await this.tick();
  }

  async alarm() { await this.tick(); }

  async tick() {
    if (this.ticking) { this.again = true; return this.ticking; }
    this.ticking = (async () => {
      try {
        do { this.again = false; await this.tickOnce(); } while (this.again);
      } finally { this.ticking = null; }
    })();
    return this.ticking;
  }

  async tickOnce() {
    const now = Date.now();

    // 1. Watchdog for stuck jobs
    for (const j of [...this.jobs.values()]) {
      if (!ACTIVE.includes(j.status)) continue;
      if (j.status === 'starting' && now - j.started > START_TIMEOUT) {
        await tg(this.env, 'editMessageText', { chat_id: j.chat_id, message_id: j.msg_id, text: '❌ گیت‌هاب این کار را به موقع شروع نکرد.' });
        this.dropJob(j.id);
      } else if (j.status !== 'starting' && now - (j.hb || now) > HB_TIMEOUT) {
        await tg(this.env, 'editMessageText', { chat_id: j.chat_id, message_id: j.msg_id, text: '❌ ارتباط با سرور گیت‌هاب قطع شد.' });
        this.dropJob(j.id);
      }
    }

    // 2. Dispatch queued jobs
    const limits = { dl: this.cfg.dl.max, tr: this.cfg.tr.max, tolink: 3 };
    for (const kind of ['dl', 'tr', 'tolink']) {
      const mine = [...this.jobs.values()].filter((j) => j.kind === kind);
      let active = mine.filter((j) => ACTIVE.includes(j.status)).length;
      const queued = mine.filter((j) => j.status === 'queued').sort((a, b) => a.created - b.created);

      for (const j of queued) {
        if (active >= limits[kind]) break;
        j.status = 'starting';
        j.started = now;
        j.hb = now;
        this.saveJob(j);

        const r = await this.dispatch({ id: j.id, kind: j.kind });
        if (!r.ok) {
          await tg(this.env, 'editMessageText', {
            chat_id: j.chat_id, message_id: j.msg_id, text: `❌ خطا در ارسال به گیت‌هاب:\n${r.error}`,
          });
          this.dropJob(j.id);
          continue;
        }
        await tg(this.env, 'editMessageText', {
          chat_id: j.chat_id, message_id: j.msg_id, parse_mode: 'HTML',
          text: `🚀 <b>در حال آماده‌سازی سرور گیت‌هاب...</b>\n📄 <code>${escHtml(j.title)}</code>`,
          reply_markup: { inline_keyboard: [[{ text: '❌ لغو', callback_data: `cancel:${j.id}`, style: 'danger' }]] },
        });
        active++;
      }
    }

    // 3. Auto-delete expired direct links from STORE_CHAT
    for (const l of [...this.links.values()]) {
      if (l.exp <= now) {
        const ids = l.ids || [];
        for (let k = 0; k < ids.length; k += 100) {
          await tg(this.env, 'deleteMessages', { chat_id: l.chat, message_ids: ids.slice(k, k + 100) }).catch(() => {});
        }
        this.dropLink(l.id);
      }
    }

    // 4. Plan next alarm
    let next = Infinity;
    if ([...this.jobs.values()].some((j) => ACTIVE.includes(j.status) || j.status === 'queued')) {
      next = Math.min(next, now + 30000);
    }
    for (const l of this.links.values()) {
      next = Math.min(next, Math.max(now + 10000, l.exp + 2000));
    }
    if (next !== Infinity) {
      await this.state.storage.setAlarm(next);
    }
  }

  // ==================== Runner Hooks ====================
  async handleRunnerHook(request, path) {
    const key = request.headers.get('X-Runner-Key') || '';
    if (!this.env.RUNNER_KEY || key !== this.env.RUNNER_KEY) return json({ error: 'forbidden' }, 403);
    const d = await request.json().catch(() => ({}));
    const j = this.jobs.get(String(d.id || ''));
    if (!j) return json({ stop: true });

    if (path === '/hook/start') {
      j.status = 'downloading';
      j.run_id = Number(d.run_id) || 0;
      j.hb = Date.now();
      this.saveJob(j);
      return json({
        job: j,
        cfg: this.cfg[j.kind] || {},
        link_hours: this.cfg.link_hours,
        store: this.env.STORE_CHAT || '',
      });
    }
    if (path === '/hook/hb') {
      j.hb = Date.now();
      if (d.status) j.status = d.status;
      this.saveJob(j);
      return json({ stop: false });
    }
    if (path === '/hook/link_done') {
      if (d.ids && d.exp && d.chat) {
        this.saveLink({ id: j.id, chat: String(d.chat), ids: d.ids, exp: Number(d.exp) * 1000 });
      }
      this.dropJob(j.id);
      await this.tick();
      return json({ ok: true });
    }
    if (path === '/hook/done' || path === '/hook/fail') {
      this.dropJob(j.id);
      await this.tick();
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
        client_payload: { ...payload, base: this.kv.base || '' },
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
  if (Date.now() / 1000 > exp) return plain('⏳ این لینک منقضی شده است.', 410);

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
function pickMedia(m) {
  const d = m.document || m.video || m.audio || m.animation || m.voice || m.video_note;
  if (d) return { size: d.file_size || 0, name: d.file_name || '' };
  if (m.photo && m.photo.length) return { size: m.photo[m.photo.length - 1].file_size || 0, name: 'photo.jpg' };
  return null;
}
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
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
