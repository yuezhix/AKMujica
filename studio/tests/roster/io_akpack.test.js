'use strict';
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const path = require('path');
const io = require(path.join(__dirname, '..', '..', 'src', 'io'));
const { createAkpack, parseAkpack, validateAkpack, computeContentHash } = io;

function sampleContent() {
  return {
    meta: { title: '危机合约 #5 资料包', author: 'mujica', locale: 'zh_CN' },
    stages: [{ levelId: 'obt/crisis/v2/level_crisis_v2_05-01', options: { moveMultiplier: 0.5 } }],
    crisisRuneTrees: [{ seasonId: 'crisis_v2_season_5_1', stageId: 'crisis_v2_05-01', runes: [{ runeId: 'r1', key: 'enemy_attribute_mul', score: 3, mutexGroupKey: 'g1', blackboard: [{ key: 'atk', value: 0.5 }] }] }],
    operatorPresets: [{ charId: 'char_002_amiya', skillIndex: 2, moduleId: null, note: '中文 #5 备注' }],
    windupFrames: [
      { charId: 'char_002_amiya', skillId: 'skchr_amiya_2', windupFrames: 12, baselineAspd: 100, recordedAt: '2026-12-20T10:00:00.000Z' },
      { charId: 'char_017_huang', skillId: null, windupFrames: 0, baselineAspd: 115.5, recordedAt: '2026-12-21T10:00:00.000Z' },
    ],
    playbooks: [{ name: '#5-799-C', squad: [{ charId: 'char_002_amiya', profession: 'CASTER', skillIndex: 2 }], nested: { deep: [1, 2, { x: 'y' }] } }],
  };
}

test('akpack plain JSON round-trip is lossless', () => {
  const content = sampleContent();
  const buf = createAkpack(content, { createdAt: '2026-12-25T00:00:00.000Z' });
  assert.ok(Buffer.isBuffer(buf));
  assert.notStrictEqual(buf[0], 0x1f);
  const pack = parseAkpack(buf);
  assert.strictEqual(pack.format, 'akpack');
  assert.strictEqual(pack.formatVersion, 1);
  assert.strictEqual(pack.createdAt, '2026-12-25T00:00:00.000Z');
  assert.match(pack.contentHash, /^[0-9a-f]{64}$/);
  for (const k of Object.keys(content)) assert.deepStrictEqual(pack[k], content[k], k);
  // re-pack -> identical hash (canonical, key-order independent)
  const reordered = {};
  for (const k of Object.keys(content).reverse()) reordered[k] = content[k];
  assert.strictEqual(parseAkpack(createAkpack(reordered)).contentHash, pack.contentHash);
  // string input
  assert.deepStrictEqual(parseAkpack(buf.toString('utf8')), pack);
});

test('akpack gzip round-trip auto-detects magic 1f8b', () => {
  const content = sampleContent();
  const gz = createAkpack(content, { gzip: true });
  assert.strictEqual(gz[0], 0x1f);
  assert.strictEqual(gz[1], 0x8b);
  const pack = parseAkpack(gz);
  for (const k of Object.keys(content)) assert.deepStrictEqual(pack[k], content[k]);
  const plain = parseAkpack(zlib.gunzipSync(gz));
  assert.deepStrictEqual(plain, pack);
});

test('akpack defaults missing sections and validates clean packs', () => {
  const pack = parseAkpack(createAkpack({ meta: { a: 1 } }));
  assert.deepStrictEqual(pack.stages, []);
  assert.deepStrictEqual(pack.windupFrames, []);
  const r = validateAkpack(pack);
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
});

test('akpack HASH_MISMATCH on tampering', () => {
  const pack = JSON.parse(createAkpack(sampleContent()).toString('utf8'));
  pack.windupFrames[0].windupFrames = 13;
  const r = validateAkpack(pack);
  assert.strictEqual(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'HASH_MISMATCH'));
  assert.throws(() => parseAkpack(JSON.stringify(pack)), (e) => e.code === 'HASH_MISMATCH');
});

test('akpack privacy: strip by default, reject on request', () => {
  const content = sampleContent();
  content.meta.uid = '12345678';
  content.meta.video = 'https://www.bilibili.com/video/BV1xx411c7mD';
  content.playbooks[0].source_uid = '999';
  content.playbooks[0].nested.sourceUid = 'abc';
  content.operatorPresets[0].note = '参考 https://b23.tv/AbCdEf 打法';
  content.stages[0].ref = 'space.bilibili.com/1234';

  const pack = parseAkpack(createAkpack(content));
  assert.strictEqual(pack.meta.uid, undefined);
  assert.strictEqual(pack.playbooks[0].source_uid, undefined);
  assert.strictEqual(pack.playbooks[0].nested.sourceUid, undefined);
  assert.strictEqual(pack.meta.title, '危机合约 #5 资料包');
  const text = JSON.stringify(pack);
  assert.ok(!/bilibili|b23\.tv/i.test(text), text);
  assert.strictEqual(pack.operatorPresets[0].note, '参考 打法');
  assert.deepStrictEqual(io.findPrivacyViolations(pack), []);

  assert.throws(() => createAkpack(content, { privacy: 'reject' }), (e) => e.code === 'PRIVACY_VIOLATION' && e.errors.length >= 5);
});

test('akpack parse/validate REJECT packs carrying uid or bilibili links', () => {
  // forge a pack with correct hash but private data (e.g. hand-edited by a third-party tool)
  const forge = (extra) => {
    const pack = JSON.parse(createAkpack(sampleContent()).toString('utf8'));
    Object.assign(pack.meta, extra);
    pack.contentHash = computeContentHash(pack);
    return pack;
  };
  for (const extra of [{ uid: '1' }, { source_uid: '1' }, { sourceUid: '1' }, { link: 'see b23.tv/x' }, { up: 'https://space.bilibili.com/1' }]) {
    const pack = forge(extra);
    const r = validateAkpack(pack);
    assert.strictEqual(r.ok, false);
    assert.ok(r.errors.some((e) => e.code === 'PRIVACY_VIOLATION'), JSON.stringify(extra));
    assert.ok(!r.errors.some((e) => e.code === 'HASH_MISMATCH'));
    assert.throws(() => parseAkpack(JSON.stringify(pack)), (e) => e.code === 'PRIVACY_VIOLATION');
    assert.throws(() => parseAkpack(zlib.gzipSync(JSON.stringify(pack))), (e) => e.code === 'PRIVACY_VIOLATION');
  }
});

test('akpack windupFrames validation', () => {
  const bad = (entry) => () => createAkpack({ windupFrames: [entry] });
  const base = { charId: 'c', skillId: 's', windupFrames: 3, baselineAspd: 100, recordedAt: '2026-01-01T00:00:00Z' };
  assert.doesNotThrow(bad(base));
  assert.throws(bad({ ...base, windupFrames: 1.5 }), (e) => e.code === 'INVALID_WINDUP');
  assert.throws(bad({ ...base, windupFrames: -1 }), (e) => e.code === 'INVALID_WINDUP');
  assert.throws(bad({ ...base, baselineAspd: 0 }), (e) => e.code === 'INVALID_WINDUP');
  assert.throws(bad({ ...base, charId: '' }), (e) => e.code === 'INVALID_WINDUP');
  const pack = parseAkpack(createAkpack({ windupFrames: [{ ...base, recordedAt: undefined }] }), { withReport: true });
  assert.ok(pack.warnings.some((w) => w.code === 'WINDUP_NO_TIMESTAMP'));
});

test('akpack rejects garbage, wrong format and future versions', () => {
  assert.throws(() => parseAkpack('not json'), (e) => e.code === 'INVALID_JSON');
  assert.throws(() => parseAkpack(Buffer.from([0x1f, 0x8b, 1, 2, 3])), (e) => e.code === 'INVALID_GZIP');
  assert.throws(() => parseAkpack('{"format":"zip"}'), (e) => e.code === 'INVALID_FORMAT');
  const pack = JSON.parse(createAkpack({}).toString('utf8'));
  pack.formatVersion = 2;
  assert.ok(validateAkpack(pack).errors.some((e) => e.code === 'UNSUPPORTED_VERSION'));
});
