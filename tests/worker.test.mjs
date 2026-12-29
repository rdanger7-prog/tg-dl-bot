// Phase 2 downloader-side pure helpers (intake parser + auto filename).
// Run: node --test tests/worker.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNbMagnetMessage, sanitizeAutoFilename } from '../worker.js';

const MAGNET = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Cum4k+Molly+Smith';
const MAGNET2 = 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NB = 'https://www.naughtyblog.me/12345/hardcore-reverse-orgy.html';
const NB2 = 'https://naughtyblog.me/67890/other-film.html';
const EXAMPLE = '@Janfadaxxx Breiny Zoe, Jasminy Villar, Molly Smith, Rebeca Villar, Sofia Smith & Yessica Bunny - Hardcore Reverse Orgy 4on6.mp4';

test('NB + magnet, NB first', () => {
  const r = parseNbMagnetMessage(`${NB}\n${MAGNET}`);
  assert.equal(r.phase2, true);
  assert.equal(r.multiple, false);
  assert.equal(r.nbUrl, NB);
  assert.equal(r.magnet, MAGNET);
  assert.equal(r.manualName, '');
});

test('NB + magnet, magnet first, with surrounding text', () => {
  const r = parseNbMagnetMessage(`این فیلمه ${MAGNET} و اینم لینکش: ${NB} مرسی`);
  assert.equal(r.phase2, true);
  assert.equal(r.magnet, MAGNET);
  assert.equal(r.nbUrl, NB);
});

test('magnet-only falls through (no phase2)', () => {
  const r = parseNbMagnetMessage(MAGNET);
  assert.equal(r.phase2, false);
  assert.equal(r.multiple, false);
  assert.equal(r.magnet, MAGNET);
  assert.equal(r.nbUrl, '');
});

test('NB-only falls through (no phase2)', () => {
  const r = parseNbMagnetMessage(NB);
  assert.equal(r.phase2, false);
  assert.equal(r.multiple, false);
  assert.equal(r.nbUrl, NB);
  assert.equal(r.magnet, '');
});

test('neither magnet nor NB', () => {
  const r = parseNbMagnetMessage('سلام، یه لینک مستقیم https://example.com/file.mp4');
  assert.equal(r.phase2, false);
  assert.equal(r.magnet, '');
  assert.equal(r.nbUrl, '');
});

test('multiple magnets -> multiple diagnostic flag, first magnet kept', () => {
  const r = parseNbMagnetMessage(`${NB} ${MAGNET} ${MAGNET2}`);
  assert.equal(r.phase2, false);
  assert.equal(r.multiple, true);
  assert.equal(r.magnets.length, 2);
  assert.equal(r.magnet, MAGNET);
});

test('multiple NB links -> multiple diagnostic flag', () => {
  const r = parseNbMagnetMessage(`${MAGNET} ${NB} ${NB2}`);
  assert.equal(r.phase2, false);
  assert.equal(r.multiple, true);
  assert.equal(r.nbUrls.length, 2);
  assert.equal(r.nbUrl, NB);
});

test('trailing punctuation stripped from NB link', () => {
  for (const tail of ['.', ',', ')', '].', '!', '?', '...', '";']) {
    const r = parseNbMagnetMessage(`(${NB}${tail} ${MAGNET}`);
    assert.equal(r.nbUrl, NB, `tail ${tail}`);
    assert.equal(r.phase2, true);
  }
});

test("'| name' suffix is the manual name override", () => {
  const r = parseNbMagnetMessage(`${NB} ${MAGNET} | اسم دستی من`);
  assert.equal(r.phase2, true);
  assert.equal(r.manualName, 'اسم دستی من');
  assert.equal(r.magnet, MAGNET);
});

test("'magnet | name' without NB keeps manual name, magnet not polluted", () => {
  const r = parseNbMagnetMessage(`${MAGNET} | My Film`);
  assert.equal(r.magnet, MAGNET);
  assert.equal(r.manualName, 'My Film');
  assert.equal(r.phase2, false);
});

test('exact Carter example filename is unchanged', () => {
  const r = sanitizeAutoFilename(EXAMPLE);
  assert.equal(r.name, EXAMPLE);
  assert.equal(r.truncated, false);
});

test('illegal chars become _, @ & , - kept, spaces collapsed', () => {
  const r = sanitizeAutoFilename('@Janfadaxxx A/B: C*D?  E"F<G>H|I\\J & K, L - M.mp4');
  assert.equal(r.name, '@Janfadaxxx A_B_ C_D_ E_F_G_H_I_J & K, L - M.mp4');
  assert.equal(r.truncated, false);
});

test('extension always .mp4 (missing or foreign)', () => {
  assert.equal(sanitizeAutoFilename('Film Name').name, 'Film Name.mp4');
  assert.equal(sanitizeAutoFilename('Film Name.mkv').name, 'Film Name.mp4');
  assert.equal(sanitizeAutoFilename('Film Name.MP4').name, 'Film Name.mp4');
});

test('stem capped at 200 chars with truncation flag', () => {
  const long = '@Janfadaxxx ' + 'A'.repeat(250) + ' - Title.mp4';
  const r = sanitizeAutoFilename(long);
  assert.equal(r.truncated, true);
  assert.equal(r.name.length, 204); // 200 stem + .mp4
  assert.ok(r.name.endsWith('.mp4'));
  const exact = sanitizeAutoFilename('B'.repeat(200) + '.mp4');
  assert.equal(exact.truncated, false);
  assert.equal(exact.name.length, 204);
});

test('empty / illegal-only filename falls back safely', () => {
  assert.equal(sanitizeAutoFilename('').name, 'video.mp4');
  assert.equal(sanitizeAutoFilename('///').name, 'video.mp4');
});

// Downloader-only flow: draft payload carries meta state so the
// post-maker preview can show waiting/captcha instead of guessing.
import { buildDraftPayload } from '../worker.js';
const LINKS = { screenshot: 's', teaser: 't', video: 'v', direct: 'd' };
test('draft payload: meta ready -> ok + metadata + film_key', () => {
  const d = buildDraftPayload({
    jobId: 'j1', links: LINKS, nb_url: NB, film_key: 'fk',
    meta: { title: 'Wild Ride' }, meta_status: 'ok', outputs: { title: 'torrent' },
  });
  assert.equal(d.meta_status, 'ok');
  assert.equal(d.title, 'Wild Ride');
  assert.equal(d.metadata.title, 'Wild Ride');
  assert.equal(d.film_key, 'fk');
});
test('draft payload: extracting -> status extracting, no metadata', () => {
  const d = buildDraftPayload({
    jobId: 'j2', links: LINKS, nb_url: NB, film_key: null,
    meta: null, meta_status: 'extracting', outputs: { title: 'torrent' },
  });
  assert.equal(d.meta_status, 'extracting');
  assert.equal(d.metadata, undefined);
  assert.equal(d.nb_url, NB);
});
test('draft payload: captcha failed -> status + error ride along', () => {
  const d = buildDraftPayload({
    jobId: 'j3', links: LINKS, nb_url: NB, film_key: 'fk',
    meta: null, meta_status: 'failed', meta_error: 'کپچا', outputs: {},
  });
  assert.equal(d.meta_status, 'failed');
  assert.equal(d.meta_error, 'کپچا');
});
test('draft payload: plain magnet (no NB) unchanged', () => {
  const d = buildDraftPayload({ jobId: 'j4', links: LINKS, outputs: { title: 'T' } });
  assert.equal(d.nb_url, undefined);
  assert.equal(d.meta_status, undefined);
  assert.equal(d.title, 'T');
});
test('draft payload: film size rides along for caption, omitted when unknown', () => {
  const MB = 1024 * 1024;
  const d = buildDraftPayload({ jobId: 'j5', links: LINKS,
    outputs: { title: 'T', video_size: 450 * MB } });
  assert.equal(d.file_size, 450 * MB);
  const big = buildDraftPayload({ jobId: 'j6', links: LINKS,
    outputs: { title: 'T', video_size: 1285 * MB } });
  assert.equal(big.file_size, 1285 * MB);
  for (const outputs of [{ title: 'T' }, { title: 'T', video_size: 0 },
    { title: 'T', video_size: 'x' }, { title: 'T', video_size: 99999999999 }]) {
    assert.equal(buildDraftPayload({ jobId: 'j7', links: LINKS, outputs }).file_size, undefined);
  }
});

// ---- Direct-link message self-heal (stuck record auto:bcde440bc2ac) ----
// Runner sendMessage failed silently: direct_url stored, direct_msg_id
// null, automation died at the missing-outputs gate on every retry.
import { BotDO } from '../worker.js';

function makeAutomation({ healOk = true, healDesc = 'Bad Request: message is too long' } = {}) {
  const calls = { tg: [], main: [], post: [], saves: [], waitUntil: [], ticks: 0 };
  let copySeq = 500;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.tg.push({ method, body });
    const reply = (obj) => ({ ok: true, status: 200, json: async () => obj });
    if (method === 'sendMessage' && body.reply_markup?.inline_keyboard?.[0]?.[0]?.url) {
      return reply(healOk
        ? { ok: true, result: { message_id: 900 } }
        : { ok: false, description: healDesc });
    }
    if (method === 'getMe') return reply({ ok: true, result: { id: 42, username: 'dlbot' } });
    if (method === 'getChatMember') return reply({ ok: true, result: { status: 'administrator', can_post_messages: true } });
    if (method === 'copyMessage') return reply({ ok: true, result: { message_id: ++copySeq } });
    if (method === 'forwardMessage') return reply({ ok: true, result: { message_id: 600, video: { file_id: 'VFID' } } });
    if (method === 'sendMessage') return reply({ ok: true, result: { message_id: 800 } });
    return reply({ ok: true, result: { message_id: 700 } });
  };
  const binding = (bucket, result) => ({
    fetch: async (url, init) => {
      bucket.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => result };
    },
  });
  const bot = Object.create(BotDO.prototype);
  bot.env = {
    BOT_TOKEN: 'test', AUTO_KEY: 'k', ARCHIVE_CHAT: '-1005612062492',
    ADMIN_ID: '777', STORE_CHAT: '-100999',
    MAIN_BOT: binding(calls.main, { ok: true, links: { screenshot: 's', teaser: 't', video: 'v', direct: 'd' } }),
    POST_BOT: binding(calls.post, { ok: true }),
  };
  bot.kv = {};
  bot.admins = new Set();
  bot.jobs = new Map();
  bot.state = { waitUntil: (p) => calls.waitUntil.push(p) };
  bot.tick = async () => { calls.ticks++; };
  bot.saveJob = (j) => bot.jobs.set(j.id, j);
  bot.dropJob = (id) => bot.jobs.delete(id);
  bot.setJSON = (k, v) => { bot.kv[k] = JSON.stringify(v); calls.saves.push(JSON.parse(bot.kv[k])); };
  const restore = () => { globalThis.fetch = realFetch; };
  return { bot, calls, restore };
}

const stuckRec = () => ({
  jobId: 'bcde440bc2ac', chatId: 777, kind: 'tr', status: 'error',
  archive: {}, links: null, nb_url: NB, film_key: 'fk',
  meta: { title: 'STUCK in a Desk Chair' }, meta_status: 'ok',
  outputs: {
    screenshot_msg_id: 11, teaser_msg_id: 12, video_msg_id: 13,
    direct_url: 'https://dl.example/dl/4102444800/sig/mfid/path/film.mp4',
    direct_msg_id: null, title: 'STUCK in a Desk Chair',
  },
});

test('self-heal: direct_url without direct_msg_id -> message, archive x4, links, draft', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    await bot.runAutomation(rec);
    assert.equal(rec.status, 'done');
    assert.equal(rec.outputs.direct_msg_id, 900);
    // healed id persisted before/within the run
    assert.ok(calls.saves.some((s) => s.outputs?.direct_msg_id === 900));
    const heal = calls.tg.find((c) => c.method === 'sendMessage' && c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.url);
    assert.equal(heal.body.chat_id, 777);
    assert.equal(heal.body.parse_mode, 'HTML');
    assert.equal(heal.body.link_preview_options.is_disabled, true);
    assert.ok(heal.body.text.includes(`<code>${rec.outputs.direct_url}</code>`));
    assert.equal(heal.body.reply_markup.inline_keyboard[0][0].text, '⬇️ دانلود مستقیم');
    assert.equal(heal.body.reply_markup.inline_keyboard[0][0].url, rec.outputs.direct_url);
    const copies = calls.tg.filter((c) => c.method === 'copyMessage');
    assert.deepEqual(copies.map((c) => c.body.message_id), [11, 12, 13, 900]);
    assert.deepEqual(copies.slice(0, 3).map((c) => c.body.caption), ['', '', '']);
    assert.equal('caption' in copies[3].body, false);
    assert.equal(calls.main.length, 1);
    assert.equal(calls.main[0].body.direct_url, rec.outputs.direct_url);
    assert.deepEqual(calls.main[0].body.archive_ids, { screenshot: 501, teaser: 502, video: 503 });
    assert.equal(calls.post.length, 1);
    assert.deepEqual(calls.post[0].body.links, { screenshot: 's', teaser: 't', video: 'v', direct: 'd' });
    assert.equal(calls.post[0].body.metadata.title, 'STUCK in a Desk Chair');

    // second retry is idempotent: done record, zero new calls
    const before = JSON.stringify([calls.tg.length, calls.main.length, calls.post.length]);
    await bot.runAutomation(rec);
    assert.equal(JSON.stringify([calls.tg.length, calls.main.length, calls.post.length]), before);
  } finally { restore(); }
});

test('self-heal idempotent: archive/links already stored are not recreated', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.archive = { screenshot: 501, teaser: 502, video: 503, direct: 504 };
    rec.links = { screenshot: 's', teaser: 't', video: 'v', direct: 'd' };
    await bot.runAutomation(rec);
    assert.equal(rec.status, 'done');
    assert.equal(rec.outputs.direct_msg_id, 900);
    assert.equal(calls.tg.filter((c) => c.method === 'copyMessage').length, 0);
    assert.equal(calls.main.length, 0);
    assert.equal(calls.post.length, 1);
  } finally { restore(); }
});

test('self-heal failure: distinct diagnostic, not "خروجی ناقص"', async () => {
  const { bot, calls, restore } = makeAutomation({ healOk: false });
  try {
    const rec = stuckRec();
    await bot.runAutomation(rec);
    assert.equal(rec.status, 'error');
    assert.ok(rec.error.includes('پیام لینک مستقیم نیست'), rec.error);
    assert.ok(rec.error.includes('message is too long'), rec.error);
    assert.ok(!rec.error.includes('خروجی ناقص'), rec.error);
    assert.equal(rec.outputs.direct_msg_id, null);
    assert.equal(calls.tg.filter((c) => c.method === 'copyMessage').length, 0);
    assert.equal(calls.main.length, 0);
    assert.equal(calls.post.length, 0);
    const note = calls.tg.find((c) => c.method === 'sendMessage' && c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data);
    assert.equal(note.body.reply_markup.inline_keyboard[0][0].callback_data, 'auto_retry:bcde440bc2ac');
  } finally { restore(); }
});

test('no direct_url at all: "لینک مستقیم نیست", no heal attempt', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs.direct_url = null;
    await bot.runAutomation(rec);
    assert.equal(rec.status, 'error');
    assert.ok(rec.error.includes('لینک مستقیم نیست'), rec.error);
    assert.ok(!rec.error.includes('پیام لینک مستقیم نیست'), rec.error);
    assert.equal(calls.tg.filter((c) => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.url).length, 0);
  } finally { restore(); }
});

// ---- Per-output buttons ----
import { outputButtons, outputState } from '../worker.js';
const cq = { id: 'cq1' };

test('output buttons: status icons + callback data', () => {
  const rec = stuckRec();
  assert.equal(outputState(rec, 'screenshot'), 'ready');
  assert.equal(outputState(rec, 'direct'), 'healable');
  const rows = outputButtons(rec);
  assert.deepEqual(rows.flat().map((b) => b.text),
    ['✅ 📸 اسکرین‌شات', '✅ 🎞 تیزر', '✅ 🎬 فیلم', '🔁 تلاش مجدد لینک مستقیم']);
  assert.deepEqual(rows.flat().map((b) => b.callback_data),
    ['out:bcde440bc2ac:screenshot', 'out:bcde440bc2ac:teaser',
     'out:bcde440bc2ac:video', 'out:bcde440bc2ac:direct']);
  rec.outputs.teaser_msg_id = null;
  assert.equal(outputState(rec, 'teaser'), 'missing');
  assert.ok(outputButtons(rec).flat().some((b) => b.text === '🔁 تلاش مجدد تیزر'));
  rec.outputs.direct_url = null;
  assert.equal(outputState(rec, 'direct'), 'missing');
});

test('ready outputs resend separately (file_id, copy fallback, direct)', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.status = 'done';
    rec.outputs.direct_msg_id = 409;
    rec.outputs.screenshot_file_id = 'SFID';
    rec.outputs.teaser_file_id = 'TFID';
    // video: no file_id -> copyMessage from stored message 408-style id
    bot.saveAuto(rec);
    for (const key of ['screenshot', 'teaser', 'video', 'direct']) {
      await bot.handleOutputTap(cq, '777', rec.jobId, key);
    }
    const methods = calls.tg.map((c) => c.method);
    assert.ok(methods.includes('sendPhoto'));
    assert.equal(calls.tg.find((c) => c.method === 'sendPhoto').body.photo, 'SFID');
    assert.equal(calls.tg.find((c) => c.method === 'sendVideo').body.video, 'TFID');
    const copy = calls.tg.find((c) => c.method === 'copyMessage');
    assert.equal(copy.body.message_id, 13);
    assert.equal(copy.body.chat_id, 777);
    const directMsg = calls.tg.find((c) => c.method === 'sendMessage' &&
      c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.url);
    assert.equal(directMsg.body.reply_markup.inline_keyboard[0][0].url, rec.outputs.direct_url);
    assert.equal(bot.jobs.size, 0); // no download/fix job for ready outputs
  } finally { restore(); }
});

test('stuck film rescue: direct tap heals message + automation completes', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec(); // screenshot 11, teaser 12, video 13 in this fixture
    rec.outputs.screenshot_msg_id = 406;
    rec.outputs.teaser_msg_id = 407;
    rec.outputs.video_msg_id = 408;
    bot.saveAuto(rec);
    await bot.handleOutputTap(cq, '777', rec.jobId, 'direct');
    assert.equal(bot.loadAuto(rec.jobId).outputs.direct_msg_id, 900);
    assert.equal(calls.waitUntil.length, 1);
    await calls.waitUntil[0];
    const done = bot.loadAuto(rec.jobId);
    assert.equal(done.status, 'done');
    const copies = calls.tg.filter((c) => c.method === 'copyMessage');
    assert.deepEqual(copies.map((c) => c.body.message_id), [406, 407, 408, 900]);
    assert.equal(calls.main.length, 1);
    assert.equal(calls.post.length, 1);
    const success = calls.tg.filter((c) => c.method === 'sendMessage').pop();
    assert.equal(success.body.reply_markup.inline_keyboard.flat().length, 4);
  } finally { restore(); }
});

test('missing direct (no url): light fix job only, idempotent, merge completes', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs.direct_url = null;
    rec.outputs.video_file_id = 'VFID';
    bot.saveAuto(rec);
    await bot.handleOutputTap(cq, '777', rec.jobId, 'direct');
    assert.equal(bot.jobs.size, 1);
    const job = [...bot.jobs.values()][0];
    assert.equal(job.kind, 'fixout');
    assert.equal(job.fix_key, 'direct');
    assert.equal(job.fix_for, rec.jobId);
    assert.equal(job.video_file_id, 'VFID');
    assert.equal(job.url, ''); // no magnet/source re-download
    // second tap while running: no duplicate job
    await bot.handleOutputTap(cq, '777', rec.jobId, 'direct');
    assert.equal(bot.jobs.size, 1);
    // runner finishes: merge + automation resumes and completes
    bot.dropJob(job.id);
    await bot.finishFixOutput(job, {
      fix_key: 'direct',
      direct_url: 'https://dl.example/dl/4102444800/sig/mfid/path/film.mp4',
      direct_msg_id: 901,
    });
    const merged = bot.loadAuto(rec.jobId);
    assert.equal(merged.outputs.direct_msg_id, 901);
    assert.equal(merged.fix, null);
    await calls.waitUntil[calls.waitUntil.length - 1];
    assert.equal(bot.loadAuto(rec.jobId).status, 'done');
  } finally { restore(); }
});

test('missing screenshot, old record: file_id extracted via forward+delete, fix dispatched', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs.screenshot_msg_id = null;
    rec.outputs.direct_msg_id = 409;
    bot.saveAuto(rec);
    await bot.handleOutputTap(cq, '777', rec.jobId, 'screenshot');
    const fwd = calls.tg.find((c) => c.method === 'forwardMessage');
    assert.equal(fwd.body.message_id, 13);
    assert.ok(calls.tg.some((c) => c.method === 'deleteMessage' && c.body.message_id === 600));
    assert.equal(bot.loadAuto(rec.jobId).outputs.video_file_id, 'VFID');
    const job = [...bot.jobs.values()][0];
    assert.equal(job.kind, 'fixout');
    assert.equal(job.fix_key, 'screenshot');
    assert.equal(job.video_file_id, 'VFID');
  } finally { restore(); }
});

test('missing video / no stored film: diagnostic, never re-downloads', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs.video_msg_id = null;
    rec.outputs.teaser_msg_id = null;
    bot.saveAuto(rec);
    await bot.handleOutputTap(cq, '777', rec.jobId, 'video');
    await bot.handleOutputTap(cq, '777', rec.jobId, 'teaser');
    assert.equal(bot.jobs.size, 0);
    const diags = calls.tg.filter((c) => c.method === 'sendMessage' && c.body.text.includes('دانلود خودکار شروع نشد'));
    assert.equal(diags.length, 2);
    assert.ok(diags[0].body.text.includes('مگنت'));
    // ready resend + per-output retry rows + overall retry
    assert.equal(diags[0].body.reply_markup.inline_keyboard.flat().length, 5);
    assert.ok(diags[0].body.reply_markup.inline_keyboard.flat()
      .some((b) => b.callback_data === 'outall:bcde440bc2ac'));
  } finally { restore(); }
});

test('output tap is admin-only; fix failure clears state with diagnostic', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs.direct_url = null;
    rec.outputs.video_file_id = 'VFID';
    bot.saveAuto(rec);
    await bot.handleOutputTap(cq, '12345', rec.jobId, 'direct');
    assert.equal(bot.jobs.size, 0);
    const denied = calls.tg.find((c) => c.method === 'answerCallbackQuery');
    assert.ok(denied.body.text.includes('دسترسی ندارید'));
    await bot.handleOutputTap(cq, '777', rec.jobId, 'direct');
    const job = [...bot.jobs.values()][0];
    bot.dropJob(job.id);
    await bot.failFixOutput(job, 'boom');
    assert.equal(bot.loadAuto(rec.jobId).fix, null);
    const note = calls.tg.filter((c) => c.method === 'sendMessage').pop();
    assert.ok(note.body.text.includes('ناموفق بود'));
    assert.ok(note.body.text.includes('boom'));
    assert.equal(note.body.reply_markup.inline_keyboard.flat().length, 5);
  } finally { restore(); }
});

// ---- 4-line progress message + retry buttons ----
import { renderProgressText, initialProgState, progressButtons, missingOutputKeys } from '../worker.js';

test('progress render: waiting / active pct / active stage-only / done / error', () => {
  const state = initialProgState(null, null, '');
  let text = renderProgressText({ title: 'Film', state, header: '🕒 <b>در صف انتظار...</b>' });
  assert.ok(text.includes('📸 اسکرین‌شات: ⏳ در انتظار <code>[░░░░░░░░░░░░] 0%</code>'));
  assert.ok(text.includes('🎞 تیزر: ⏳ در انتظار'));
  assert.ok(text.includes('🎬 فیلم: ⏳ در انتظار'));
  assert.ok(text.includes('🔗 لینک مستقیم: ⏳ در انتظار'));

  state.video = { state: 'active', pct: 42, stage: '🧲 در حال دانلود تورنت' };
  state.screenshot = { state: 'active', pct: null, stage: 'در حال ارسال اسکرین‌شات' };
  state.teaser = { state: 'done', pct: 100, stage: '' };
  state.direct = { state: 'error', pct: null, stage: 'ساخت لینک مستقیم ناموفق بود' };
  text = renderProgressText({ title: 'Film', state, detail: '📦 <code>800 MB / 1.90 GB</code>' });
  assert.ok(text.includes('🎬 فیلم: 🔄 🧲 در حال دانلود تورنت <code>[█████░░░░░░░] 42%</code>'), text);
  // no real percentage -> honest stage text, no bar, no fake %
  const shotLine = text.split('\n').find((l) => l.includes('اسکرین‌شات'));
  assert.equal(shotLine, '📸 اسکرین‌شات: 🔄 در حال ارسال اسکرین‌شات');
  assert.ok(text.includes('🎞 تیزر: ✅ آماده <code>[████████████] 100%</code>'));
  assert.ok(text.includes('🔗 لینک مستقیم: ❌ خطا (ساخت لینک مستقیم ناموفق بود)'));
});

test('progress buttons: overall only when something is incomplete', () => {
  const rec = stuckRec();
  rec.outputs.direct_msg_id = 409;
  rec.status = 'done';
  assert.deepEqual(missingOutputKeys(rec), []);
  assert.ok(!progressButtons(rec).flat().some((b) => b.callback_data.startsWith('outall:')));
  rec.outputs.teaser_msg_id = null;
  rec.status = 'error';
  const rows = progressButtons(rec);
  assert.ok(rows.flat().some((b) => b.text === '🔁 تلاش مجدد تیزر' &&
    b.callback_data === 'out:bcde440bc2ac:teaser'));
  assert.ok(rows.flat().some((b) => b.text === '🔁 تلاش مجدد کلی (فقط مراحل ناقص)' &&
    b.callback_data === 'outall:bcde440bc2ac'));
  // ready outputs keep separate resend buttons
  assert.ok(rows.flat().some((b) => b.text === '✅ 📸 اسکرین‌شات'));
});

test('precreate: progress record + job spec for plain direct job, queued 4 lines', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const j = bot.addJob({ kind: 'dl', chat_id: 777, msg_id: 555, url: 'https://x/f.mp4', title: 'Film' });
    const rec = bot.precreateAuto(j);
    assert.equal(rec.prog_msg_id, 555);
    assert.equal(rec.job_spec.url, 'https://x/f.mp4');
    assert.equal(rec.status, 'awaiting_outputs');
    await bot.updateQueuedMsg(j);
    const edit = calls.tg.find((c) => c.method === 'editMessageText');
    assert.equal(edit.body.message_id, 555);
    assert.ok(edit.body.text.includes('📸 اسکرین‌شات: ⏳ در انتظار'));
    assert.ok(edit.body.text.includes('🔗 لینک مستقیم: ⏳ در انتظار'));
    assert.equal(edit.body.reply_markup.inline_keyboard[0][0].callback_data, `cancel:${j.id}`);
  } finally { restore(); }
});

test('retry-all: film ready -> sequential fixout queue, no re-download, then automation', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs.teaser_msg_id = null;
    rec.outputs.direct_url = null;
    rec.outputs.video_file_id = 'VFID';
    rec.prog_msg_id = 555;
    rec.job_spec = { kind: 'tr', url: MAGNET, title: 'Film', opts: {} };
    bot.saveAuto(rec);
    await bot.handleRetryAll(cq, '777', rec.jobId);
    await calls.waitUntil[calls.waitUntil.length - 1];
    assert.equal(bot.jobs.size, 1);
    let job = [...bot.jobs.values()][0];
    assert.equal(job.kind, 'fixout');
    assert.equal(job.fix_key, 'teaser');
    assert.equal(job.msg_id, 555); // same progress message
    assert.equal(job.url, '');
    // finish teaser -> direct fix starts automatically (queue)
    bot.dropJob(job.id);
    await bot.finishFixOutput(job, { fix_key: 'teaser', teaser_msg_id: 412, teaser_file_id: 'TF2' });
    assert.equal(bot.jobs.size, 1);
    job = [...bot.jobs.values()][0];
    assert.equal(job.fix_key, 'direct');
    bot.dropJob(job.id);
    await bot.finishFixOutput(job, {
      fix_key: 'direct',
      direct_url: 'https://dl.example/dl/4102444800/sig/mfid/path/film.mp4',
      direct_msg_id: 901,
    });
    await calls.waitUntil[calls.waitUntil.length - 1];
    assert.equal(bot.loadAuto(rec.jobId).status, 'done');
    assert.equal(calls.main.length, 1);
    assert.equal(calls.post.length, 1);
  } finally { restore(); }
});

test('retry-all: film missing -> explicit re-download of incomplete stages only', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs.video_msg_id = null;
    rec.outputs.direct_url = null;
    rec.prog_msg_id = 555;
    rec.job_spec = { kind: 'tr', url: MAGNET, title: 'Film', custom_name: 'Film', opts: {} };
    bot.saveAuto(rec);
    await bot.handleRetryAll(cq, '777', rec.jobId);
    assert.equal(bot.jobs.size, 1);
    const job = [...bot.jobs.values()][0];
    assert.equal(job.kind, 'tr');
    assert.equal(job.url, MAGNET);
    assert.equal(job.msg_id, 555);
    assert.equal(job.retry_for, rec.jobId);
    // screenshot + teaser already ready: only direct is rebuilt
    assert.deepEqual(job.only_outputs, ['direct']);
    assert.equal(job.prev_outputs.screenshot_msg_id, 11);
    assert.equal(job.prev_outputs.teaser_msg_id, 12);
    // second tap while running: no duplicate download
    await bot.handleRetryAll(cq, '777', rec.jobId);
    assert.equal(bot.jobs.size, 1);
    // completion merges into the original record + automation
    bot.dropJob(job.id);
    const started = bot.maybeStartAutomation(job, {
      screenshot_msg_id: 11, teaser_msg_id: 12, video_msg_id: 413,
      video_file_id: 'VF2',
      direct_url: 'https://dl.example/dl/4102444800/sig/mfid/path/film.mp4',
      direct_msg_id: 902, title: 'Film',
    });
    assert.equal(started, true);
    await calls.waitUntil[calls.waitUntil.length - 1];
    assert.equal(bot.loadAuto(rec.jobId).status, 'done');
    assert.equal(calls.main.length, 1);
    assert.deepEqual(calls.tg.filter((c) => c.method === 'copyMessage')
      .map((c) => c.body.message_id), [11, 12, 413, 902]);
  } finally { restore(); }
});

test('finalize error: active line error, waiting stays, retry buttons on same message', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    const rec = stuckRec();
    rec.outputs = { screenshot_msg_id: 11, title: 'Film' };
    rec.prog = initialProgState(null, null, '');
    rec.prog.screenshot = { state: 'done', pct: 100, stage: '' };
    rec.prog.video = { state: 'active', pct: 42, stage: '🧲 در حال دانلود تورنت' };
    rec.prog_msg_id = 555;
    rec.job_spec = { kind: 'tr', url: MAGNET, title: 'Film', opts: {} };
    bot.saveAuto(rec);
    await bot.finalizeProgError(
      { id: rec.jobId, chat_id: 777, msg_id: 555, kind: 'tr', title: 'Film' },
      'aria2 download error');
    const edit = calls.tg.filter((c) => c.method === 'editMessageText').pop();
    assert.equal(edit.body.message_id, 555);
    assert.ok(edit.body.text.includes('📸 اسکرین‌شات: ✅ آماده'));
    assert.ok(edit.body.text.includes('🎬 فیلم: ❌ خطا'));
    assert.ok(edit.body.text.includes('🎞 تیزر: ⏳ در انتظار'));
    assert.ok(edit.body.text.includes('🔗 لینک مستقیم: ⏳ در انتظار'));
    const btns = edit.body.reply_markup.inline_keyboard.flat();
    assert.ok(btns.some((b) => b.text === '🔁 تلاش مجدد فیلم'));
    assert.ok(btns.some((b) => b.callback_data === 'outall:bcde440bc2ac'));
    assert.equal(bot.loadAuto(rec.jobId).status, 'error');
    assert.equal(bot.jobs.size, 0); // nothing restarted by itself
  } finally { restore(); }
});

test('hook done with missing teaser: final progress message + retry buttons', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    bot.env.RUNNER_KEY = 'k';
    const j = bot.addJob({ kind: 'tr', chat_id: 777, msg_id: 555, url: MAGNET, title: 'Film' });
    bot.precreateAuto(j);
    const prog = initialProgState(null, null, '');
    prog.screenshot = { state: 'done', pct: 100, stage: '' };
    prog.teaser = { state: 'error', pct: null, stage: 'ساخت تیزر ناموفق بود' };
    prog.video = { state: 'done', pct: 100, stage: '' };
    prog.direct = { state: 'done', pct: 100, stage: '' };
    const req = {
      headers: { get: () => 'k' },
      json: async () => ({
        id: j.id, prog,
        outputs: {
          screenshot_msg_id: 11, teaser_msg_id: null, video_msg_id: 13,
          video_file_id: 'VFID',
          direct_url: 'https://dl.example/dl/4102444800/sig/mfid/path/film.mp4',
          direct_msg_id: 409, title: 'Film',
        },
      }),
    };
    await bot.handleRunnerHook(req, '/hook/done');
    await calls.waitUntil[calls.waitUntil.length - 1];
    const edits = calls.tg.filter((c) => c.method === 'editMessageText' && c.body.message_id === 555);
    assert.ok(edits.length >= 1);
    const final = edits[edits.length - 1];
    assert.ok(final.body.text.includes('🎞 تیزر: ❌ خطا'), final.body.text);
    assert.ok(final.body.text.includes('🎬 فیلم: ✅ آماده'));
    const btns = final.body.reply_markup.inline_keyboard.flat();
    assert.ok(btns.some((b) => b.text === '🔁 تلاش مجدد تیزر'));
    assert.ok(btns.some((b) => b.callback_data === `outall:${j.id}`));
  } finally { restore(); }
});

// ---- Phase 3: duplicate warning + daily download queue ----
function makePhase3({ filmStatus = 'none', filmStatusError = false, extractRes = null } = {}) {
  const { bot, calls, restore } = makeAutomation();
  calls.postPaths = [];
  calls.dispatches = [];
  bot.env.POST_BOT = {
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const path = new URL(url).pathname;
      calls.post.push({ url, body });
      calls.postPaths.push(path);
      if (path === '/internal/film-status') {
        if (filmStatusError) {
          return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not_found' }) };
        }
        const status = typeof filmStatus === 'function' ? filmStatus(body) : filmStatus;
        return { ok: true, status: 200, json: async () => ({ ok: true, status }) };
      }
      if (path === '/internal/extract') {
        return { ok: true, status: 200, json: async () => extractRes ||
          ({ ok: true, pending: true, film_key: 'fk-extract', meta: null }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };
  bot.cfg = { dl: { max: 2, threads: 8 }, tr: { max: 3 }, yt: { max: 2 }, link_hours: 24 };
  bot.links = new Map();
  bot.probes = new Map();
  bot.ticking = null;
  bot.again = false;
  bot.state = {
    waitUntil: (p) => calls.waitUntil.push(p),
    storage: { setAlarm: async () => {} },
  };
  bot.delKV = (k) => { delete bot.kv[k]; };
  bot.setKV = (k, v) => { bot.kv[k] = v; };
  bot.tick = BotDO.prototype.tick.bind(bot);
  bot.dispatch = async (payload) => { calls.dispatches.push(payload); return { ok: true }; };
  return { bot, calls, restore };
}

async function drainWaitUntil(calls) {
  while (calls.waitUntil.length) {
    const ps = calls.waitUntil.splice(0);
    await Promise.all(ps);
  }
}

async function nbPanel(bot, { filmKey = 'fk1', title = 'Film A' } = {}) {
  return bot.createOptPanel({
    uid: '777', chat_id: 777, kind: 'tr', url: MAGNET, title,
    nb_url: NB, film_key: filmKey, meta_status: 'ok', meta: { title },
  });
}

const lastPanelEdit = (calls) => calls.tg.filter((c) => c.method === 'editMessageText').pop();

test('phase3 dup published: warning on panel, start blocked, continue resumes with options', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'published' });
  try {
    const p = await nbPanel(bot);
    await drainWaitUntil(calls);
    assert.deepEqual(calls.postPaths, ['/internal/film-status']);
    assert.equal(calls.post[0].body.film_key, 'fk1');
    const edit = lastPanelEdit(calls);
    assert.ok(edit.body.text.includes('هشدار تکراری: این فیلم قبلاً منتشر شده'), edit.body.text);
    const btns = edit.body.reply_markup.inline_keyboard.flat().map((b) => b.text);
    assert.ok(btns.includes('⚠️ با این حال ادامه بده'));
    assert.ok(!btns.includes('🚀 شروع دانلود'));
    // Carter's own options on this panel must survive the confirm.
    const pending = bot.getPending(p.id);
    pending.watermark = false;
    pending.intro = false;
    bot.savePending(pending);
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:start`);
    assert.equal(bot.jobs.size, 0); // download did NOT start
    assert.ok(bot.getPending(p.id));
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:dupgo`);
    assert.equal(bot.jobs.size, 1);
    const job = [...bot.jobs.values()][0];
    assert.equal(job.opts.watermark, false);
    assert.equal(job.opts.intro, false);
    assert.equal(job.dup_confirmed, true);
    assert.equal(job.status, 'starting');
    assert.deepEqual(calls.dispatches.map((d) => d.id), [job.id]);
  } finally { restore(); }
});

test('phase3 dup queued: warning, cancel drops panel, no job', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'queued' });
  try {
    const p = await nbPanel(bot);
    await drainWaitUntil(calls);
    assert.ok(lastPanelEdit(calls).body.text.includes('توی صف انتشار/پیش‌نمایش پست‌سازه'));
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:start`);
    assert.equal(bot.jobs.size, 0);
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:cancel`);
    assert.equal(bot.getPending(p.id), null);
    assert.equal(bot.jobs.size, 0);
    assert.equal(calls.dispatches.length, 0);
  } finally { restore(); }
});

test('phase3 dup none: checked line on panel, start proceeds', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  try {
    const p = await nbPanel(bot);
    await drainWaitUntil(calls);
    assert.ok(lastPanelEdit(calls).body.text.includes('قبلاً منتشر نشده'));
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:start`);
    assert.equal(bot.jobs.size, 1);
    assert.equal([...bot.jobs.values()][0].status, 'starting');
  } finally { restore(); }
});

test('phase3 dup endpoint error/invalid: diagnostic on panel, download not locked', async () => {
  for (const opts of [{ filmStatusError: true }, { filmStatus: 'weird' }]) {
    const { bot, calls, restore } = makePhase3(opts);
    try {
      const p = await nbPanel(bot);
      await drainWaitUntil(calls);
      const text = lastPanelEdit(calls).body.text;
      assert.ok(text.includes('بررسی تکراری بودن ممکن نشد'), text);
      assert.ok(text.includes('دانلود قفل نشد'), text);
      await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:start`);
      assert.equal(bot.jobs.size, 1);
      assert.equal([...bot.jobs.values()][0].dup_status, 'error');
    } finally { restore(); }
  }
});

test('phase3 dup gate at start: film_key fetched via extract, then status blocks', async () => {
  const seen = [];
  const { bot, calls, restore } = makePhase3({
    filmStatus: (body) => { seen.push(body.film_key); return 'published'; },
    extractRes: { ok: true, pending: true, film_key: 'fk-new', meta: null },
  });
  try {
    const p = await bot.createOptPanel({
      uid: '777', chat_id: 777, kind: 'tr', url: MAGNET, title: 'Film A',
      nb_url: NB, film_key: null, meta_status: 'extracting',
    });
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:start`);
    assert.deepEqual(calls.postPaths, ['/internal/extract', '/internal/film-status']);
    assert.deepEqual(seen, ['fk-new']);
    assert.equal(bot.jobs.size, 0);
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:dupgo`);
    const job = [...bot.jobs.values()][0];
    assert.equal(job.film_key, 'fk-new');
  } finally { restore(); }
});

test('phase3 dup local: same film_key already downloading warns even if endpoint says none', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  try {
    const j1 = bot.addJob({
      kind: 'tr', chat_id: 777, msg_id: 1001, url: MAGNET, title: 'Film A',
      nb_url: NB, film_key: 'fk1', meta_status: 'ok',
    });
    j1.status = 'downloading';
    bot.saveJob(j1);
    bot.precreateAuto(j1);
    const p = await nbPanel(bot);
    await drainWaitUntil(calls);
    assert.ok(lastPanelEdit(calls).body.text.includes('همین فیلم الان توی دانلودر'));
    await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:start`);
    assert.equal(bot.jobs.size, 1); // only the first film
  } finally { restore(); }
});

test('phase3 early film_key (pending extract) triggers panel duplicate warning', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'queued' });
  try {
    const p = await bot.createOptPanel({
      uid: '777', chat_id: 777, kind: 'tr', url: MAGNET, title: 'Film A',
      nb_url: NB, film_key: null, meta_status: 'extracting',
    });
    await bot.applyFilmKeyEarly(p.id, 'fk1');
    const pending = bot.getPending(p.id);
    assert.equal(pending.film_key, 'fk1');
    assert.equal(pending.dup_status, 'queued');
    assert.ok(lastPanelEdit(calls).body.text.includes('هشدار تکراری'));
  } finally { restore(); }
});

async function addNbJob(bot, title, filmKey, msgId, opts = {}) {
  const j = bot.addJob({
    kind: 'tr', chat_id: 777, msg_id: msgId, url: MAGNET, title,
    custom_name: `${title}.mp4`, nb_url: NB, film_key: filmKey,
    meta: { title }, meta_status: 'ok',
    opts: { subtitle: false, cover_mode: 'auto', intro: true, outro: true, watermark: true, wm_pos: 'tl', ...opts },
  });
  bot.precreateAuto(j);
  await bot.updateQueuedMsg(j);
  return j;
}

const hookReq = (id, body) => ({
  headers: { get: () => 'k' },
  json: async () => ({ id, ...body }),
});
const doneOutputs = (title) => ({
  screenshot_msg_id: 11, teaser_msg_id: 12, video_msg_id: 13,
  direct_url: 'https://dl.example/dl/4102444800/sig/mfid/path/film.mp4',
  direct_msg_id: 14, title,
});

test('phase3 queue: two films one-by-one, نفر ۱ message, options kept, draft order = queue order', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    bot.env.RUNNER_KEY = 'k';
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    const j2 = await addNbJob(bot, 'Film2', 'fk2', 1002,
      { watermark: false, intro: false, wm_pos: 'br' });
    await bot.tick();
    assert.equal(bot.jobs.get(j1.id).status, 'starting');
    assert.equal(bot.jobs.get(j2.id).status, 'queued');
    assert.deepEqual(calls.dispatches.map((d) => d.id), [j1.id]);
    const qEdit = calls.tg.filter((c) => c.method === 'editMessageText' && c.body.message_id === 1002).pop();
    assert.ok(qEdit.body.text.includes('در صف دانلود، نفر ۱'), qEdit.body.text);
    assert.ok(qEdit.body.text.includes('Film1'));
    assert.ok(qEdit.body.text.includes('📸 اسکرین‌شات: ⏳ در انتظار')); // 4 lines kept
    const qBtns = qEdit.body.reply_markup.inline_keyboard.flat();
    assert.ok(qBtns.some((b) => b.callback_data === `cancel:${j2.id}`));
    assert.ok(qBtns.some((b) => b.callback_data === 'dlqueue'));

    // First download finishes: second must wait for automation
    // (archive -> links -> draft), then start by itself.
    await bot.handleRunnerHook(hookReq(j1.id, { outputs: doneOutputs('Film1') }), '/hook/done');
    assert.equal(bot.jobs.get(j2.id).status, 'queued');
    assert.equal(calls.dispatches.length, 1);
    await drainWaitUntil(calls);
    assert.equal(bot.loadAuto(j1.id).status, 'done');
    assert.equal(bot.jobs.get(j2.id).status, 'starting');
    assert.deepEqual(calls.dispatches.map((d) => d.id), [j1.id, j2.id]);
    const j2job = bot.jobs.get(j2.id);
    assert.equal(j2job.opts.watermark, false);
    assert.equal(j2job.opts.intro, false);
    assert.equal(j2job.opts.wm_pos, 'br');
    assert.equal(j2job.custom_name, 'Film2.mp4');
    const startEdit = calls.tg.filter((c) => c.method === 'editMessageText' && c.body.message_id === 1002).pop();
    assert.ok(startEdit.body.text.includes('در حال آماده‌سازی سرور گیت‌هاب'), startEdit.body.text);

    await bot.handleRunnerHook(hookReq(j2.id, { outputs: doneOutputs('Film2') }), '/hook/done');
    await drainWaitUntil(calls);
    const drafts = calls.post.filter((c) => c.url.endsWith('/internal/draft'));
    assert.deepEqual(drafts.map((d) => d.body.job_id), [j1.id, j2.id]);
    assert.equal(bot.loadAuto(j2.id).status, 'done');
  } finally { restore(); }
});

test('phase3 queue: cancel queued film, next position refreshes to نفر ۱', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    const j2 = await addNbJob(bot, 'Film2', 'fk2', 1002);
    const j3 = await addNbJob(bot, 'Film3', 'fk3', 1003);
    await bot.tick();
    assert.equal(bot.jobs.get(j3.id).queue_pos_shown, 2);
    await bot.handleUpdate({
      callback_query: {
        id: 'cq9', from: { id: 777 },
        message: { chat: { id: 777 }, message_id: 1002 },
        data: `cancel:${j2.id}`,
      },
    });
    assert.equal(bot.jobs.get(j2.id), undefined);
    assert.equal(bot.jobs.get(j1.id).status, 'starting');
    assert.equal(bot.jobs.get(j3.id).status, 'queued');
    assert.equal(bot.jobs.get(j3.id).queue_pos_shown, 1);
    const edit = calls.tg.filter((c) => c.method === 'editMessageText' && c.body.message_id === 1003).pop();
    assert.ok(edit.body.text.includes('در صف دانلود، نفر ۱'), edit.body.text);
  } finally { restore(); }
});

test('phase3 queue: first film final error releases queue, second starts itself', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    bot.env.RUNNER_KEY = 'k';
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    const j2 = await addNbJob(bot, 'Film2', 'fk2', 1002);
    await bot.tick();
    await bot.handleRunnerHook(hookReq(j1.id, { error: 'torrent dead' }), '/hook/fail');
    await drainWaitUntil(calls);
    assert.equal(bot.loadAuto(j1.id).status, 'error');
    assert.equal(bot.jobs.get(j2.id).status, 'starting');
    assert.deepEqual(calls.dispatches.map((d) => d.id), [j1.id, j2.id]);
  } finally { restore(); }
});

test('phase3 queue: dispatch failure of head promotes next film, queue not locked', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    let n = 0;
    bot.dispatch = async (payload) => {
      calls.dispatches.push(payload);
      return ++n === 1 ? { ok: false, error: 'gh down' } : { ok: true };
    };
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    const j2 = await addNbJob(bot, 'Film2', 'fk2', 1002);
    await bot.tick();
    await drainWaitUntil(calls);
    assert.equal(bot.jobs.get(j1.id), undefined);
    assert.equal(bot.loadAuto(j1.id).status, 'error');
    assert.equal(bot.jobs.get(j2.id).status, 'starting');
  } finally { restore(); }
});

test('phase3 queue status: active + waiting listed, dlqueue button answers', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    await addNbJob(bot, 'Film2', 'fk2', 1002);
    await bot.tick();
    const text = bot.queueStatusText();
    assert.ok(text.includes('وضعیت صف دانلود'));
    assert.ok(text.includes('Film1'));
    assert.ok(text.includes('Film2 — نفر ۱'));
    await bot.handleUpdate({
      callback_query: {
        id: 'cq10', from: { id: 777 },
        message: { chat: { id: 777 }, message_id: 1002 },
        data: 'dlqueue',
      },
    });
    const sent = calls.tg.filter((c) => c.method === 'sendMessage').pop();
    assert.ok(sent.body.text.includes('وضعیت صف دانلود'));
    assert.equal(bot.jobs.get(j1.id).status, 'starting');
  } finally { restore(); }
});

test('phase3 queue scope: plain magnet keeps old limits, NB films still serialize', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    const plain = bot.addJob({ kind: 'tr', chat_id: 777, msg_id: 1000, url: MAGNET, title: 'Plain' });
    bot.precreateAuto(plain);
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    const j2 = await addNbJob(bot, 'Film2', 'fk2', 1002);
    await bot.tick();
    assert.equal(bot.jobs.get(plain.id).status, 'starting');
    assert.equal(bot.jobs.get(j1.id).status, 'starting');
    assert.equal(bot.jobs.get(j2.id).status, 'queued');
  } finally { restore(); }
});

test('phase3 queue: link_done drop still occupies queue until automation settles', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    bot.env.RUNNER_KEY = 'k';
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    const j2 = await addNbJob(bot, 'Film2', 'fk2', 1002);
    await bot.tick();
    // Simulate a long download: automation record timestamp is old.
    const rec = bot.loadAuto(j1.id);
    rec.updated = Date.now() - 60 * 60 * 1000;
    bot.kv[bot.autoKey(j1.id)] = JSON.stringify(rec);
    await bot.handleRunnerHook(hookReq(j1.id, {}), '/hook/link_done');
    assert.equal(bot.jobs.get(j1.id), undefined);
    assert.equal(bot.jobs.get(j2.id).status, 'queued'); // not dispatched early
    assert.equal(calls.dispatches.length, 1);
    await bot.handleRunnerHook(hookReq(j1.id, { outputs: doneOutputs('Film1') }), '/hook/done');
    await drainWaitUntil(calls);
    assert.equal(bot.jobs.get(j2.id).status, 'starting');
  } finally { restore(); }
});

// ---- Late auto-name: Start tapped before NaughtyBlog metadata ----
// Carter's BrattySis panel (2026-12-19): extraction takes ~2 min and
// the name still showed «پیش‌فرض». Starting then must NOT lose the
// auto name: it lands on job+record, rides the heartbeat response to
// the runner (applied before processing/final upload), and outputs
// already sent get corrected in place. Manual name always wins.
const AUTO_META = {
  title: 'Amalia Davis - Bratty Sis',
  filename: '@Janfadaxxx Amalia Davis - Bratty Sis.mp4',
};

async function startBeforeMeta(bot, calls, extra = {}) {
  const p = await bot.createOptPanel({
    uid: '777', chat_id: 777, kind: 'tr', url: MAGNET,
    title: 'BrattySis 26 12 18 Amalia Davis',
    nb_url: NB, film_key: null, meta_status: 'extracting', ...extra,
  });
  const panelMsg = calls.tg.filter((c) => c.method === 'sendMessage').pop();
  await bot.handleOptCallback(cq, '777', 777, 800, `opt:${p.id}:start`);
  const job = [...bot.jobs.values()][0];
  return { p, panelMsg, job };
}

test('late name: start before meta -> meta lands on job+record+heartbeat', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  try {
    const { p, panelMsg, job } = await startBeforeMeta(bot, calls);
    // Panel promised the exact behaviour; job started with no name.
    assert.ok(panelMsg.body.text.includes(
      'شروع شد؛ اسم خودکار وقتی اطلاعات رسید روی فایل می‌نشیند'), panelMsg.body.text);
    assert.ok(panelMsg.body.text.includes('<i>پیش‌فرض</i>'));
    assert.equal(job.custom_name, '');
    assert.equal(job.meta_status, 'extracting');
    const statusEdit = calls.tg.filter((c) => c.method === 'editMessageText').pop();
    assert.ok(statusEdit.body.text.includes(
      'شروع شد؛ اسم خودکار وقتی اطلاعات رسید روی فایل می‌نشیند'), statusEdit.body.text);

    await bot.applyExtractResult(p.id, { film_key: 'fk1', meta: AUTO_META }, '');
    assert.equal(job.custom_name, AUTO_META.filename);
    assert.equal(job.meta_status, 'ok');
    const rec = bot.loadAuto(job.id);
    assert.equal(rec.custom_name, AUTO_META.filename);
    assert.equal(rec.job_spec.custom_name, AUTO_META.filename);
    assert.equal(rec.meta_status, 'ok');

    // Runner learns the final filename from the heartbeat response.
    bot.env.RUNNER_KEY = 'rk';
    const req = {
      headers: { get: () => 'rk' },
      json: async () => ({ id: job.id, status: 'downloading' }),
    };
    const res = await bot.handleRunnerHook(req, '/hook/hb');
    const body = await res.json();
    assert.equal(body.nb.custom_name, AUTO_META.filename);
    assert.equal(body.nb.meta_status, 'ok');
  } finally { restore(); }
});

test('late name: manual name always wins over late metadata', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  try {
    const { p, job } = await startBeforeMeta(bot, calls, {
      custom_name: 'اسم دستی من.mp4', name_source: 'manual',
    });
    assert.equal(job.custom_name, 'اسم دستی من.mp4');
    await bot.applyExtractResult(p.id, { film_key: 'fk1', meta: AUTO_META }, '');
    assert.equal(job.custom_name, 'اسم دستی من.mp4');
    const rec = bot.loadAuto(job.id);
    assert.equal(rec.custom_name, 'اسم دستی من.mp4');
    assert.equal(rec.job_spec.custom_name, 'اسم دستی من.mp4');
    assert.equal(rec.meta_status, 'ok'); // metadata still merges for the preview
    bot.env.RUNNER_KEY = 'rk';
    const res = await bot.handleRunnerHook({
      headers: { get: () => 'rk' },
      json: async () => ({ id: job.id, status: 'downloading' }),
    }, '/hook/hb');
    assert.equal((await res.json()).nb.custom_name, '');
  } finally { restore(); }
});

test('late name: extraction failure -> default name + Persian diagnostic + preview completes', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  try {
    const { p, job } = await startBeforeMeta(bot, calls);
    await bot.applyExtractResult(p.id, null, 'کپچای NaughtyBlog (403)');
    assert.equal(job.custom_name, '');
    assert.equal(job.meta_status, 'failed');
    const rec = bot.loadAuto(job.id);
    assert.equal(rec.meta_status, 'failed');
    const diag = bot.nbDiagLine(job);
    assert.ok(diag.includes('اسم پیش‌فرض ماند'), diag);
    assert.ok(diag.includes('کپچای NaughtyBlog (403)'), diag);
    const note = calls.tg.filter((c) => c.method === 'sendMessage').pop();
    assert.ok(note.body.text.includes('اسم پیش‌فرض ماند'), note.body.text);
    // Draft still completes the preview queue with the failure state.
    const draft = buildDraftPayload({ ...rec, links: LINKS });
    assert.equal(draft.meta_status, 'failed');
    assert.ok(draft.meta_error.includes('کپچا'));
  } finally { restore(); }
});

test('late name: meta after outputs sent -> captions/direct/record corrected, no re-download', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  const innerFetch = globalThis.fetch;
  const manifest = { v: 1, n: 'BrattySis 26 12 18 Amalia Davis.mp4', s: 100, c: 19, e: 4102444800, p: [['videos/chunk.bin', 'CFID', 100]] };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/file/bot')) {
      return { ok: true, status: 200, json: async () => manifest };
    }
    if (u.endsWith('/getFile')) {
      const body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({
        ok: true, result: { file_path: body.file_id === 'NEWMFID' ? 'documents/new.json' : 'documents/old.json' },
      }) };
    }
    if (u.endsWith('/sendDocument')) {
      assert.ok(init.body instanceof FormData);
      return { ok: true, status: 200, json: async () => ({
        ok: true, result: { message_id: 950, document: { file_id: 'NEWMFID' } },
      }) };
    }
    return innerFetch(url, init);
  };
  try {
    bot.env.STORE_CHAT = '-100999';
    const job = bot.addJob({
      kind: 'tr', chat_id: 777, msg_id: 800, url: MAGNET,
      title: 'BrattySis 26 12 18 Amalia Davis',
      nb_url: NB, film_key: 'fk1', meta_status: 'extracting', nb_pid: 'pid-late',
    });
    bot.precreateAuto(job);
    const rec = bot.loadAuto(job.id);
    rec.status = 'done';
    rec.links = { ...LINKS };
    rec.archive = { screenshot: 501, teaser: 502, video: 503, direct: 504 };
    rec.outputs = {
      screenshot_msg_id: 11, teaser_msg_id: 12, video_msg_id: 13,
      direct_url: 'https://dl.example/dl/4102444800/oldsig/OLDMFID/b2xk/BrattySis.mp4',
      direct_msg_id: 14,
      title: 'BrattySis 26 12 18 Amalia Davis',
      sent_title: 'BrattySis 26 12 18 Amalia Davis',
      screenshot_caption: '🖼️ <b>BrattySis 26 12 18 Amalia Davis</b>\n⏱ 30:00 | 📐 1920x1080 | 📦 500 MB',
    };
    bot.saveAuto(rec);
    bot.dropJob(job.id); // download finished; only the record remains

    await bot.applyExtractResult('pid-late', { film_key: 'fk1', meta: AUTO_META }, '');

    const stem = '@Janfadaxxx Amalia Davis - Bratty Sis';
    const after = bot.loadAuto(job.id);
    assert.equal(after.custom_name, AUTO_META.filename);
    assert.equal(after.outputs.title, stem);
    assert.equal(after.outputs.sent_title, stem);
    assert.ok(after.outputs.direct_url.includes('/NEWMFID/'), after.outputs.direct_url);
    assert.ok(decodeURIComponent(after.outputs.direct_url).endsWith(AUTO_META.filename));
    const caps = calls.tg.filter((c) => c.method === 'editMessageCaption');
    assert.deepEqual(caps.map((c) => c.body.message_id), [11, 12, 13]);
    assert.ok(caps[0].body.caption.includes(stem) && caps[0].body.caption.includes('⏱ 30:00'), caps[0].body.caption);
    assert.ok(caps[2].body.caption.includes(stem));
    const directEdits = calls.tg.filter((c) => c.method === 'editMessageText' &&
      String(c.body.text || '').includes('لینک دانلود مستقیم'));
    assert.deepEqual(directEdits.map((c) => c.body.message_id), [14, 504]);
    const note = calls.tg.filter((c) => c.method === 'sendMessage').pop();
    assert.ok(note.body.text.includes('اسم خودکار NaughtyBlog رسید'), note.body.text);
    assert.ok(note.body.text.includes('دوباره دانلود/انکد نشد'), note.body.text);
    // Preview draft re-posted with metadata (queue completes).
    const draft = calls.post.filter((c) => c.url.endsWith('/internal/draft')).pop();
    assert.equal(draft.body.meta_status, 'ok');
    assert.equal(draft.body.metadata.title, AUTO_META.title);
  } finally { globalThis.fetch = innerFetch; restore(); }
});

// ---- Manual «نام فیلم» follows the Janfada auto-name template ----
import { normalizeManualFilename } from '../worker.js';
test('manual name: Carter example gets @Janfadaxxx prefix + .mp4', () => {
  const r = normalizeManualFilename('Katy Rose & Daruma Rai - STUCK in a Desk Chair');
  assert.equal(r.name, '@Janfadaxxx Katy Rose & Daruma Rai - STUCK in a Desk Chair.mp4');
  assert.equal(r.truncated, false);
});
test('manual name: existing prefix / .mp4 never duplicated', () => {
  const want = '@Janfadaxxx Katy Rose & Daruma Rai - STUCK in a Desk Chair.mp4';
  assert.equal(normalizeManualFilename('@Janfadaxxx Katy Rose & Daruma Rai - STUCK in a Desk Chair').name, want);
  assert.equal(normalizeManualFilename('Katy Rose & Daruma Rai - STUCK in a Desk Chair.mp4').name, want);
  assert.equal(normalizeManualFilename('@Janfadaxxx Katy Rose & Daruma Rai - STUCK in a Desk Chair.mp4').name, want);
  assert.equal(normalizeManualFilename('@janfadaxxx  Katy Rose & Daruma Rai - STUCK in a Desk Chair.MP4').name, want);
});
test('manual name: other extension becomes .mp4, illegal chars cleaned', () => {
  assert.equal(normalizeManualFilename('Katy Rose - Film.mkv').name,
    '@Janfadaxxx Katy Rose - Film.mp4');
  assert.equal(normalizeManualFilename('A/B: C*D?').name, '@Janfadaxxx A_B_ C_D.mp4');
});
test('manual name: length cap + truncation flag like auto path', () => {
  const r = normalizeManualFilename('A'.repeat(250));
  assert.equal(r.truncated, true);
  assert.equal(r.name.length, 204);
  assert.ok(r.name.startsWith('@Janfadaxxx '));
});
test('manual name button: panel shows the full final name before start', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  try {
    const p = await bot.createOptPanel({
      uid: '777', chat_id: 777, kind: 'tr', url: MAGNET, title: 'Film',
      nb_url: NB, film_key: 'fk1', meta_status: 'extracting',
    });
    bot.setJSON('wait:777', { action: 'opt_name', pid: p.id });
    await bot.handleWaitInput('777', 777,
      { text: 'Katy Rose & Daruma Rai - STUCK in a Desk Chair' },
      { action: 'opt_name', pid: p.id });
    const pending = bot.getPending(p.id);
    assert.equal(pending.custom_name,
      '@Janfadaxxx Katy Rose & Daruma Rai - STUCK in a Desk Chair.mp4');
    assert.equal(pending.name_source, 'manual');
    const panel = calls.tg.filter((c) => c.method === 'sendMessage').pop();
    assert.ok(panel.body.text.includes(
      '<code>@Janfadaxxx Katy Rose &amp; Daruma Rai - STUCK in a Desk Chair.mp4</code>'),
      panel.body.text);
  } finally { restore(); }
});

// ---- NB extraction speed: fast early polling, parallel dispatch ----
import { nbPollDelayMs } from '../worker.js';
test('nb poll delay: 2-5s early, backs off to 8s (was flat 15s)', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 20].map(nbPollDelayMs),
    [2000, 2000, 3000, 3000, 4000, 5000, 5000, 6000, 8000, 8000]);
});
test('nb cache hit landing before panel save is not dropped', async () => {
  const { bot, calls, restore } = makePhase3({ filmStatus: 'none' });
  try {
    const applying = bot.applyExtractResult('pid-early',
      { film_key: 'fk1', meta: AUTO_META }, '');
    await new Promise((r) => setTimeout(r, 300));
    await bot.createOptPanel({
      id: 'pid-early', uid: '777', chat_id: 777, kind: 'tr', url: MAGNET,
      title: 'BrattySis', nb_url: NB, film_key: null, meta_status: 'extracting',
    });
    await applying;
    const pending = bot.getPending('pid-early');
    assert.equal(pending.meta_status, 'ok');
    assert.equal(pending.custom_name, AUTO_META.filename);
  } finally { restore(); }
});

test('brain intake: precomputed filename applied, no re-extraction', async () => {
  const { bot, calls, restore } = makeAutomation();
  try {
    bot.env.AUTO_KEY = 'autokey';
    bot.sql = { exec: () => {} };
    bot.setKV = (k, v) => { bot.kv[k] = v; };
    let extracts = 0;
    bot.extractNbMeta = async () => { extracts++; };
    bot.ensureDupGate = async () => ({ blocked: false });
    const req = new Request('https://internal/internal/intake', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-auto-key': 'autokey' },
      body: JSON.stringify({
        nb_url: 'https://www.naughtyblog.st/fake-college-katy-rose-daruma-rai/',
        film_key: 'fk123', magnet: MAGNET, user_id: '777',
        title: 'STUCK in a Desk Chair',
        filename: '@Janfadaxxx Katy Rose & Daruma Rai - STUCK in a Desk Chair.mp4',
        metadata: { title: 'STUCK in a Desk Chair', studio: 'FakeHub' },
      }),
    });
    const res = await bot.handleInternalIntake(req);
    const body = await res.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(extracts, 0, 'downloader must not re-run extraction');
    const job = [...bot.jobs.values()][0];
    assert.ok(job, 'job started');
    assert.equal(job.custom_name,
      '@Janfadaxxx Katy Rose & Daruma Rai - STUCK in a Desk Chair.mp4');
    assert.equal(job.meta_status, 'ok');
    assert.equal(job.film_key, 'fk123');
    assert.equal(job.meta.studio, 'FakeHub');
  } finally { restore(); }
});

// ---- Restart button (شروع مجدد) for a slow source download ----
// Full path through handleUpdate routing: arm -> confirm -> old
// GitHub runs cancelled -> same job re-dispatched as attempt 2 ->
// stale attempt-1 hooks rejected -> queue position preserved.
import { activeJobButtons } from '../worker.js';

const restartTap = (bot, id, uid = 777, msgId = 1001) => bot.handleUpdate({
  callback_query: {
    id: 'cq-restart-' + Math.random(), from: { id: uid },
    message: { chat: { id: 777 }, message_id: msgId },
    data: `restart:${id}`,
  },
});
const lastAnswer = (calls) =>
  calls.tg.filter((c) => c.method === 'answerCallbackQuery').pop();

test('restart buttons: only while source download is running', () => {
  const btns = (j) => activeJobButtons(j).flat().map((b) => b.callback_data);
  assert.deepEqual(btns({ id: 'x', kind: 'tr', status: 'downloading', phase: 'downloading' }),
    ['restart:x', 'cancel:x']);
  assert.deepEqual(btns({ id: 'x', kind: 'st', status: 'starting', phase: 'downloading' }),
    ['restart:x', 'cancel:x']);
  assert.deepEqual(btns({ id: 'x', kind: 'tr', status: 'queued', phase: 'downloading' }), ['cancel:x']);
  assert.deepEqual(btns({ id: 'x', kind: 'tr', status: 'uploading', phase: 'processing' }), ['cancel:x']);
  assert.deepEqual(btns({ id: 'x', kind: 'tr', status: 'downloading', phase: 'processing' }), ['cancel:x']);
  assert.deepEqual(btns({ id: 'x', kind: 'fixout', status: 'downloading', phase: 'processing' }), ['cancel:x']);
  assert.deepEqual(btns({ id: 'x', kind: 'tolink', status: 'downloading', phase: 'downloading' }), ['cancel:x']);
});

test('restart: confirm tap, old runs cancelled, attempt 2 dispatched, stale hooks rejected, queue kept', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    bot.env.RUNNER_KEY = 'k';
    bot.env.GH_TOKEN = 'gh-test';
    bot.env.GH_REPO = 'rdanger7-prog/tg-dl-bot';
    bot.users = new Set(['999']);
    const ghCalls = [];
    let j1ref = null;
    bot.gh = async (path, init = {}) => {
      ghCalls.push({ path, method: init.method || 'GET' });
      if (path.includes('/actions/runs?')) {
        return { ok: true, status: 200, json: async () => ({ workflow_runs: [
          { id: 111, name: `tr-${j1ref.id}`, status: 'in_progress' },
          { id: 112, name: `tr-${j1ref.id}`, status: 'queued' },
          { id: 113, name: `tr-${j1ref.id}`, status: 'completed' },
          { id: 114, name: 'tr-otherjob', status: 'in_progress' },
        ] }) };
      }
      return { ok: true, status: 202, json: async () => ({}) };
    };
    const j1 = await addNbJob(bot, 'Film1', 'fk1', 1001);
    j1ref = j1;
    const j2 = await addNbJob(bot, 'Film2', 'fk2', 1002);
    await bot.tick();
    assert.equal(bot.jobs.get(j1.id).status, 'starting');
    assert.deepEqual(calls.dispatches, [{ id: j1.id, kind: 'tr', attempt: 1 }]);
    const seqBefore = j1.seq;
    // Slow torrent, as in Carter's screenshot: 2%, a few peers.
    j1.status = 'downloading';
    j1.phase = 'downloading';
    j1.run_id = 111;
    j1.prog = { video: { state: 'active', pct: 2, stage: '🧲 در حال دانلود تورنت' } };
    bot.saveJob(j1);

    // A non-owner allowed user cannot restart someone else's job.
    await restartTap(bot, j1.id, 999);
    assert.ok(lastAnswer(calls).body.text.includes('دسترسی ندارید'));
    assert.equal(bot.jobs.get(j1.id).restart_armed_at, 0);

    // First tap only arms the confirmation; nothing is cancelled yet.
    await restartTap(bot, j1.id);
    assert.equal(lastAnswer(calls).body.show_alert, true);
    assert.ok(lastAnswer(calls).body.text.includes('دوباره'));
    assert.equal(calls.dispatches.length, 1);
    assert.equal(ghCalls.length, 0);
    assert.equal(bot.jobs.get(j1.id).attempt, 1);

    // Second tap executes the real restart.
    await restartTap(bot, j1.id);
    const after = bot.jobs.get(j1.id);
    assert.equal(after.attempt, 2);
    assert.equal(after.restart_count, 1);
    assert.equal(after.seq, seqBefore); // queue position preserved
    assert.equal(after.status, 'starting'); // fresh runner dispatched
    assert.equal(after.run_id, 0);
    assert.deepEqual(calls.dispatches[1], { id: j1.id, kind: 'tr', attempt: 2 });
    // Both active old runs cancelled; completed/other jobs untouched.
    const cancels = ghCalls.filter((c) => c.method === 'POST').map((c) => c.path);
    assert.ok(cancels.some((p) => p.endsWith('/runs/111/cancel')), cancels.join(','));
    assert.ok(cancels.some((p) => p.endsWith('/runs/112/cancel')), cancels.join(','));
    assert.ok(!cancels.some((p) => p.includes('/113/') || p.includes('/114/')));
    // Next film still waits behind the restarted head.
    assert.equal(bot.jobs.get(j2.id).status, 'queued');
    assert.equal(bot.jobs.get(j2.id).queue_pos_shown, 1);
    // Progress message shows the fresh start with restart+cancel.
    const edit = calls.tg.filter((c) => c.method === 'editMessageText' && c.body.message_id === 1001).pop();
    assert.ok(edit.body.text.includes('آماده‌سازی سرور گیت‌هاب'), edit.body.text);
    assert.deepEqual(edit.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data),
      [`restart:${j1.id}`, `cancel:${j1.id}`]);

    // Old runner heartbeat: stale attempt, told to stop, no state change.
    let res = await bot.handleRunnerHook(
      hookReq(j1.id, { attempt: 1, status: 'downloading', phase: 'downloading',
        prog: { video: { state: 'active', pct: 99, stage: 'old' } } }), '/hook/hb');
    let body = await res.json();
    assert.equal(body.stop, true);
    assert.equal(body.stale_attempt, true);
    assert.equal(bot.jobs.get(j1.id).status, 'starting');
    assert.notEqual(bot.jobs.get(j1.id).prog.video.pct, 99);

    // Old runner done-hook cannot finalize the film or release the queue.
    res = await bot.handleRunnerHook(
      hookReq(j1.id, { attempt: 1, outputs: doneOutputs('Film1') }), '/hook/done');
    body = await res.json();
    assert.equal(body.stop, true);
    assert.equal(bot.loadAuto(j1.id).status, 'awaiting_outputs');
    assert.equal(bot.jobs.get(j2.id).status, 'queued');
    assert.equal(calls.dispatches.length, 2);

    // Fresh runner heartbeat is accepted.
    res = await bot.handleRunnerHook(
      hookReq(j1.id, { attempt: 2, status: 'downloading', phase: 'downloading',
        prog: { video: { state: 'active', pct: 5, stage: '🧲 در حال دانلود تورنت' } } }), '/hook/hb');
    body = await res.json();
    assert.equal(body.stop, false);
    assert.equal(bot.jobs.get(j1.id).status, 'downloading');
    assert.equal(bot.jobs.get(j1.id).prog.video.pct, 5);

    // Cooldown: an immediate re-tap explains the wait, no re-dispatch.
    await restartTap(bot, j1.id);
    assert.ok(lastAnswer(calls).body.text.includes('ثانیه'));
    assert.equal(calls.dispatches.length, 2);
    assert.equal(bot.jobs.get(j1.id).attempt, 2);

    // Once processing starts, restart refuses (would duplicate outputs).
    const cur = bot.jobs.get(j1.id);
    cur.last_restart_at = Date.now() - 60000;
    bot.saveJob(cur);
    await bot.handleRunnerHook(
      hookReq(j1.id, { attempt: 2, status: 'downloading', phase: 'processing' }), '/hook/hb');
    await restartTap(bot, j1.id);
    assert.ok(lastAnswer(calls).body.text.includes('پردازش/آپلود'));
    assert.equal(calls.dispatches.length, 2);

    // Queued film: restart is meaningless and refused honestly.
    await restartTap(bot, j2.id, 777, 1002);
    assert.ok(lastAnswer(calls).body.text.includes('توی صفه'));
    assert.equal(calls.dispatches.length, 2);
  } finally { restore(); }
});

test('restart: ready outputs preserved, only the download restarts', async () => {
  const { bot, calls, restore } = makePhase3();
  try {
    const j = bot.addJob({
      kind: 'dl', chat_id: 777, msg_id: 555, url: 'https://x/f.mp4', title: 'Film',
      prev_outputs: { screenshot_msg_id: 11 },
      only_outputs: ['teaser', 'direct'],
    });
    bot.precreateAuto(j);
    const rec = bot.loadAuto(j.id);
    rec.outputs = { screenshot_msg_id: 11, title: 'Film' };
    bot.saveAuto(rec);
    j.status = 'downloading';
    j.phase = 'downloading';
    bot.saveJob(j);

    await restartTap(bot, j.id, 777, 555);
    await restartTap(bot, j.id, 777, 555);
    assert.deepEqual(calls.dispatches, [{ id: j.id, kind: 'dl', attempt: 2 }]);
    const after = bot.loadAuto(j.id);
    assert.equal(after.outputs.screenshot_msg_id, 11); // ready output kept
    assert.equal(after.prog.screenshot.state, 'done');
    assert.equal(after.prog.video.state, 'waiting');
    assert.equal(after.attempt, 2);
    const edit = calls.tg.filter((c) => c.method === 'editMessageText' && c.body.message_id === 555)
      .find((c) => c.body.text.includes('شروع مجدد'));
    assert.ok(edit, 'restart message shown');
    assert.ok(edit.body.text.includes('خروجی آماده'), edit.body.text);
    assert.ok(edit.body.text.includes('اسکرین‌شات'), edit.body.text);
  } finally { restore(); }
});
