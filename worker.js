// Telegram Direct & Torrent Video Bot on Cloudflare Workers + GitHub Actions
//
// Worker Variables & Secrets:
//   BOT_TOKEN   Telegram Bot Token (Secret)
//   ADMIN_ID    Your numeric Telegram user ID (Text)
//   GH_TOKEN    GitHub fine-grained token (Actions: R/W, Contents: R/W) (Secret)
//   GH_REPO     username/repo-name (Text)
//   RUNNER_KEY  Random secret key shared with GitHub Actions secret RUNNER_KEY (Secret)

const GH_API = 'https://api.github.com';
const ACTIVE = ['starting', 'downloading', 'uploading'];
const START_TIMEOUT = 15 * 60 * 1000;
const HB_TIMEOUT = 5 * 60 * 1000;

const DEFAULT_CFG = {
  dl: { max: 2, threads: 8 },
  tr: { max: 3 },
};

export default {
  async fetch(request, env) {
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
    this.kv = {};
    for (const r of this.sql.exec('SELECT k, v FROM kv').toArray()) this.kv[r.k] = r.v;
    this.jobs = new Map();
    for (const r of this.sql.exec('SELECT j FROM jobs').toArray()) {
      const j = JSON.parse(r.j);
      this.jobs.set(j.id, j);
    }
    const saved = this.getJSON('cfg', {});
    this.cfg = {
      dl: { ...DEFAULT_CFG.dl, ...(saved.dl || {}) },
      tr: { ...DEFAULT_CFG.tr, ...(saved.tr || {}) },
    };
  }

  setKV(k, v) { this.kv[k] = v; this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v); }
  getJSON(k, def) { try { return this.kv[k] ? JSON.parse(this.kv[k]) : def; } catch { return def; } }
  setJSON(k, v) { this.setKV(k, JSON.stringify(v)); }
  saveJob(j) { this.jobs.set(j.id, j); this.sql.exec('INSERT OR REPLACE INTO jobs (id, j) VALUES (?, ?)', j.id, JSON.stringify(j)); }
  dropJob(id) { this.jobs.delete(id); this.sql.exec('DELETE FROM jobs WHERE id = ?', id); }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/setwebhook') {
      const hookUrl = `${url.origin}/webhook`;
      const r = await tg(this.env, 'setWebhook', { url: hookUrl });
      this.setKV('base', url.origin);
      return json({ ok: r.ok, webhook: hookUrl, result: r });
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
    return new Response('Telegram Downloader Bot is running.');
  }

  // ==================== Telegram Updates ====================
  async handleUpdate(upd) {
    const adminId = String(this.env.ADMIN_ID || '');

    if (upd.callback_query) {
      const cq = upd.callback_query;
      const uid = String(cq.from.id);
      const chatId = cq.message.chat.id;
      const msgId = cq.message.message_id;
      const data = cq.data || '';

      if (data.startsWith('cancel:')) {
        const id = data.split(':')[1];
        const j = this.jobs.get(id);
        if (!j) return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'این دانلود دیگر فعال نیست.' });
        if (uid !== adminId && uid !== String(j.chat_id)) {
          return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'دسترسی ندارید.', show_alert: true });
        }
        await this.cancelJob(j);
        await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'دانلود لغو شد.' });
        await tg(this.env, 'editMessageText', { chat_id: j.chat_id, message_id: j.msg_id, text: '❌ دانلود لغو شد.' });
        return;
      }

      if (uid !== adminId) {
        return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'فقط ادمین دسترسی دارد.', show_alert: true });
      }
      await this.handleAdminCallback(cq, chatId, msgId, data);
      return;
    }

    const msg = upd.message;
    if (!msg) return;
    const chatId = msg.chat.id;
    const uid = String(msg.from.id);
    const text = (msg.text || '').trim();

    if (uid !== adminId) {
      await tg(this.env, 'sendMessage', { chat_id: chatId, text: '⛔ این ربات خصوصی است و فقط برای ادمین فعال است.' });
      return;
    }

    if (text === '/start' || text === '/help') {
      await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text:
          '👋 <b>سلام! به ربات دانلودر خوش آمدید.</b>\n\n' +
          '📥 <b>امکانات:</b>\n' +
          '• لینک مستقیم (<code>http/https</code>) بفرستید تا دانلود و به‌صورت <b>ویدیو + تامبنیل ۱۵تایی</b> ارسال شود.\n' +
          '• لینک مگنت (<code>magnet:?...</code>) یا فایل <code>.torrent</code> بفرستید.\n\n' +
          '⚙️ برای تنظیمات همزمانی و تعداد Thread دستور /panel را بزنید.',
      });
      return;
    }

    if (text === '/panel' || text === '/settings') {
      await this.sendAdminPanel(chatId);
      return;
    }

    if (text === '/queue') {
      await this.sendQueueStatus(chatId);
      return;
    }

    // Handle .torrent file upload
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

    // Handle Magnet link
    if (/^magnet:\?/i.test(text)) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت لینک مگنت در صف...',
        reply_to_message_id: msg.message_id,
      });
      let title = 'Torrent';
      const dn = /[?&]dn=([^&]+)/i.exec(text);
      if (dn) { try { title = decodeURIComponent(dn[1].replace(/\+/g, ' ')); } catch {} }
      const j = this.addJob({
        kind: 'tr',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        url: text,
        title,
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    // Handle Direct HTTP(S) link
    if (/^https?:\/\/\S+$/i.test(text)) {
      const statusMsg = await tg(this.env, 'sendMessage', {
        chat_id: chatId,
        text: '⏳ در حال ثبت لینک مستقیم در صف...',
        reply_to_message_id: msg.message_id,
      });
      let title = 'Direct Download';
      try {
        const u = new URL(text);
        title = decodeURIComponent(u.pathname.split('/').pop() || u.hostname);
      } catch {}
      const j = this.addJob({
        kind: 'dl',
        chat_id: chatId,
        msg_id: statusMsg.result.message_id,
        url: text,
        title,
      });
      await this.updateQueuedMsg(j);
      await this.tick();
      return;
    }

    await tg(this.env, 'sendMessage', {
      chat_id: chatId,
      text: '❓ لطفاً یک لینک مستقیم (http/https)، لینک مگنت یا فایل .torrent ارسال کنید، یا /panel را بزنید.',
    });
  }

  // ==================== Admin Panel ====================
  panelText() {
    const activeDl = [...this.jobs.values()].filter((j) => j.kind === 'dl' && ACTIVE.includes(j.status)).length;
    const activeTr = [...this.jobs.values()].filter((j) => j.kind === 'tr' && ACTIVE.includes(j.status)).length;
    const queued = [...this.jobs.values()].filter((j) => j.status === 'queued').length;
    return (
      `⚙️ <b>پنل مدیریت ربات</b>\n\n` +
      `🔗 <b>لینک مستقیم:</b>\n` +
      `• دانلود همزمان: <code>${this.cfg.dl.max}</code> (فعال: ${activeDl})\n` +
      `• تعداد Thread: <code>${this.cfg.dl.threads}</code> (از ۱ تا ۱۶)\n\n` +
      `🧲 <b>تورنت:</b>\n` +
      `• تورنت همزمان: <code>${this.cfg.tr.max}</code> (فعال: ${activeTr})\n\n` +
      `📋 در صف انتظار: <code>${queued}</code>`
    );
  }

  panelKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: `➖ همزمان مستقیم`, callback_data: 'cfg:dl_max:-1' },
          { text: `пряم: ${this.cfg.dl.max}`, callback_data: 'noop' },
          { text: `➕ همزمان مستقیم`, callback_data: 'cfg:dl_max:1' },
        ],
        [
          { text: `➖ Thread`, callback_data: 'cfg:dl_threads:-1' },
          { text: `Threads: ${this.cfg.dl.threads}`, callback_data: 'noop' },
          { text: `➕ Thread`, callback_data: 'cfg:dl_threads:1' },
        ],
        [
          { text: `➖ همزمان تورنت`, callback_data: 'cfg:tr_max:-1' },
          { text: `تورنت: ${this.cfg.tr.max}`, callback_data: 'noop' },
          { text: `➕ همزمان تورنت`, callback_data: 'cfg:tr_max:1' },
        ],
        [
          { text: '🔄 بروزرسانی آمار', callback_data: 'panel:refresh' },
          { text: '🧹 پاکسازی صف‌های گیرکرده', callback_data: 'panel:clear' },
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
    if (data === 'noop') {
      return tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id });
    }
    if (data.startsWith('cfg:')) {
      const [, key, deltaStr] = data.split(':');
      const delta = Number(deltaStr);
      if (key === 'dl_max') this.cfg.dl.max = clamp(this.cfg.dl.max + delta, 1, 5);
      if (key === 'dl_threads') this.cfg.dl.threads = clamp(this.cfg.dl.threads + delta, 1, 16);
      if (key === 'tr_max') this.cfg.tr.max = clamp(this.cfg.tr.max + delta, 1, 10);
      this.setJSON('cfg', this.cfg);
      await this.tick();
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'تنظیمات ذخیره شد ✅' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        parse_mode: 'HTML',
        text: this.panelText(),
        reply_markup: this.panelKeyboard(),
      });
      return;
    }
    if (data === 'panel:refresh') {
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'بروزرسانی شد' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        parse_mode: 'HTML',
        text: this.panelText(),
        reply_markup: this.panelKeyboard(),
      });
      return;
    }
    if (data === 'panel:clear') {
      for (const j of [...this.jobs.values()]) {
        await this.cancelJob(j);
      }
      await tg(this.env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'همه کارها پاکسازی شدند.' });
      await tg(this.env, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        parse_mode: 'HTML',
        text: this.panelText(),
        reply_markup: this.panelKeyboard(),
      });
    }
  }

  async sendQueueStatus(chatId) {
    const list = [...this.jobs.values()];
    if (!list.length) {
      await tg(this.env, 'sendMessage', { chat_id: chatId, text: '📭 هیچ دانلود فعالی در صف نیست.' });
      return;
    }
    const lines = list.map((j, i) => `${i + 1}. [${j.kind.toUpperCase()}] <b>${escHtml(j.title)}</b> — <code>${j.status}</code>`);
    await tg(this.env, 'sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: '📋 <b>صف دانلودها:</b>\n\n' + lines.join('\n') });
  }

  // ==================== Job Queue & Scheduler ====================
  addJob({ kind, chat_id, msg_id, url = '', torrent_file_id = '', title = '' }) {
    const j = {
      id: randomHex(6),
      kind,
      chat_id,
      msg_id,
      url,
      torrent_file_id,
      title: title.slice(0, 180),
      status: 'queued',
      created: Date.now(),
      started: 0,
      hb: Date.now(),
      run_id: 0,
    };
    this.saveJob(j);
    return j;
  }

  async updateQueuedMsg(j) {
    await tg(this.env, 'editMessageText', {
      chat_id: j.chat_id,
      message_id: j.msg_id,
      parse_mode: 'HTML',
      text: `🕒 <b>در صف انتظار...</b>\n📄 <code>${escHtml(j.title)}</code>`,
      reply_markup: { inline_keyboard: [[{ text: '❌ لغو', callback_data: `cancel:${j.id}` }]] },
    });
  }

  async cancelJob(j) {
    if (j.run_id && this.env.GH_TOKEN && this.env.GH_REPO) {
      try {
        await this.gh(`/repos/${this.env.GH_REPO}/actions/runs/${j.run_id}/cancel`, { method: 'POST' });
      } catch {}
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
    // Watchdog for stuck jobs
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

    // Dispatch queued jobs up to concurrency limit
    for (const kind of ['dl', 'tr']) {
      const mine = [...this.jobs.values()].filter((j) => j.kind === kind);
      let active = mine.filter((j) => ACTIVE.includes(j.status)).length;
      const queued = mine.filter((j) => j.status === 'queued').sort((a, b) => a.created - b.created);

      for (const j of queued) {
        if (active >= this.cfg[kind].max) break;
        j.status = 'starting';
        j.started = now;
        j.hb = now;
        this.saveJob(j);

        const r = await this.dispatch({ id: j.id, kind: j.kind });
        if (!r.ok) {
          await tg(this.env, 'editMessageText', {
            chat_id: j.chat_id,
            message_id: j.msg_id,
            text: `❌ خطا در ارسال به گیت‌هاب:\n${r.error}`,
          });
          this.dropJob(j.id);
          continue;
        }
        await tg(this.env, 'editMessageText', {
          chat_id: j.chat_id,
          message_id: j.msg_id,
          parse_mode: 'HTML',
          text: `🚀 <b>در حال آماده‌سازی سرور گیت‌هاب...</b>\n📄 <code>${escHtml(j.title)}</code>`,
          reply_markup: { inline_keyboard: [[{ text: '❌ لغو', callback_data: `cancel:${j.id}` }]] },
        });
        active++;
      }
    }

    if ([...this.jobs.values()].some((j) => ACTIVE.includes(j.status) || j.status === 'queued')) {
      await this.state.storage.setAlarm(Date.now() + 30000);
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
      return json({ job: j, cfg: this.cfg[j.kind] });
    }
    if (path === '/hook/hb') {
      j.hb = Date.now();
      if (d.status) j.status = d.status;
      this.saveJob(j);
      return json({ stop: false });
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

// ==================== Helpers ====================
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
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}
