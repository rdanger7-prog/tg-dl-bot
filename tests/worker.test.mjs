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
