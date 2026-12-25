'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const url = require('url');
const io = require(path.join(__dirname, '..', '..', 'src', 'io'));
const {
  createUserdataStore, writeJsonAtomic, readJsonWithRecovery, checkTempDirectoryGuard,
  toNativePath, safeFileUrl, assertNoFragmentLoss, sanitizeFileName, parseAkpack,
} = io;

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-io-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('writeJsonAtomic keeps previous version as .bak and leaves no temp files', () => withTmp((dir) => {
  const f = path.join(dir, 'sub', 'settings.json');
  writeJsonAtomic(f, { v: 1 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { v: 1 });
  assert.ok(!fs.existsSync(f + '.bak'));
  writeJsonAtomic(f, { v: 2 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { v: 2 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8')), { v: 1 });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(f)).sort(), ['settings.json', 'settings.json.bak']);
}));

test('readJsonWithRecovery falls back to .bak when main is corrupt', () => withTmp((dir) => {
  const f = path.join(dir, 'accounts.json');
  writeJsonAtomic(f, { accounts: ['a'] });
  writeJsonAtomic(f, { accounts: ['a', 'b'] });
  fs.writeFileSync(f, '{"accounts": ["a", "b"', 'utf8'); // simulated torn write
  const r = readJsonWithRecovery(f);
  assert.strictEqual(r.source, 'bak');
  assert.strictEqual(r.recovered, true);
  assert.deepStrictEqual(r.data, { accounts: ['a'] });
  // a write over a corrupt main must NOT clobber the good .bak
  writeJsonAtomic(f, { accounts: ['c'] });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8')), { accounts: ['a'] });
  // restore option
  fs.writeFileSync(f, 'garbage', 'utf8');
  const r2 = readJsonWithRecovery(f, { restore: true });
  assert.strictEqual(r2.source, 'bak');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { accounts: ['a'] });
  // both broken
  fs.writeFileSync(f, 'x'); fs.writeFileSync(f + '.bak', 'y');
  assert.throws(() => readJsonWithRecovery(f), (e) => e.code === 'CORRUPT_JSON');
  assert.deepStrictEqual(readJsonWithRecovery(f, { fallback: { d: 1 } }).data, { d: 1 });
  assert.throws(() => readJsonWithRecovery(path.join(dir, 'missing.json')), (e) => e.code === 'ENOENT');
}));

test('userdata store helpers: accounts, settings, playbooks, akpacks', () => withTmp((dir) => {
  const store = createUserdataStore(path.join(dir, '#5 数据'));
  assert.deepStrictEqual(store.readAccounts(), { accounts: [] });
  store.writeAccounts({ accounts: [{ name: '主号' }] });
  assert.deepStrictEqual(store.readAccounts(), { accounts: [{ name: '主号' }] });
  assert.deepStrictEqual(store.readSettings(), {});
  store.writeSettings({ theme: 'dark' });
  assert.deepStrictEqual(store.updateSettings({ fps: 30 }), { theme: 'dark', fps: 30 });
  assert.strictEqual(store.readJson('nope.json', 42), 42);
  store.writeJson('custom/x.json', [1]);
  assert.deepStrictEqual(store.readJson('custom/x.json'), [1]);
  assert.throws(() => store.resolve('../escape.json'), (e) => e.code === 'PATH_OUTSIDE_ROOT');

  store.writePlaybook('#5-799-C:编队1', { squad: [] });
  assert.deepStrictEqual(store.listPlaybooks(), ['#5-799-C_编队1']);
  assert.deepStrictEqual(store.readPlaybook('#5-799-C:编队1'), { squad: [] });
  assert.ok(path.basename(store.playbookPath('#5-799-C:编队1')).startsWith('#5-799-C'));

  store.writeAkpack('#5 资料', { meta: { t: 1 }, windupFrames: [] }, { gzip: true });
  assert.deepStrictEqual(store.listAkpacks(), ['#5 资料']);
  const raw = fs.readFileSync(store.akpackPath('#5 资料'));
  assert.strictEqual(raw[0], 0x1f);
  assert.deepStrictEqual(store.readAkpack('#5 资料').meta, { t: 1 });
  assert.deepStrictEqual(parseAkpack(raw).meta, { t: 1 });
  assert.throws(() => store.writeAkpack('bad', { meta: { uid: 1 } }, { privacy: 'reject' }), (e) => e.code === 'PRIVACY_VIOLATION');
  store.deletePlaybook('#5-799-C:编队1');
  assert.deepStrictEqual(store.listPlaybooks(), []);
}));

test('%TEMP% / archive-extraction guard blocks temp dirs (case-insensitive, Windows separators)', () => {
  const tmpDir = 'C:\\Users\\Kiosk\\AppData\\Local\\Temp';
  const env = {};
  const g = (p) => checkTempDirectoryGuard(p, { tmpDir, env });
  assert.strictEqual(g('C:\\Users\\Kiosk\\AppData\\Local\\Temp\\MujicaStudio\\Mujica.exe').blocked, true);
  assert.strictEqual(g('c:/users/kiosk/appdata/local/TEMP/x/Mujica.exe').blocked, true);
  const rar = g('D:\\Downloads\\Rar$EXa12345.6789\\Mujica.exe');
  assert.strictEqual(rar.blocked, true);
  assert.match(rar.reason, /解压/);
  assert.strictEqual(g('E:\\x\\7zO8A3B1C2D\\Mujica.exe').blocked, true);
  assert.strictEqual(g('E:\\x\\Temp1_Mujica.zip\\Mujica.exe').blocked, true);
  assert.strictEqual(checkTempDirectoryGuard(path.join(os.tmpdir(), 'a', 'b.exe'), { env }).blocked, true);
  const ok = g('D:\\Games\\#5 Mujica\\7zip-tools\\Mujica.exe');
  assert.deepStrictEqual(ok, { blocked: false, reason: null });
  assert.strictEqual(g('C:\\Users\\Kiosk\\AppData\\Local\\TempFiles\\Mujica.exe').blocked, false);
});

test('#5 path safety: file URLs encode # and never lose the fragment', () => withTmp((dir) => {
  const p = path.join(dir, '危机合约 #5', 'playbooks', '#5-799-C.json');
  const href = safeFileUrl(p);
  assert.ok(href.includes('%235'), href);
  assert.ok(!href.includes('#'), href);
  assert.strictEqual(url.fileURLToPath(href), path.resolve(p));
  assert.strictEqual(assertNoFragmentLoss(p), href);
  assert.strictEqual(toNativePath(href), path.resolve(p));
  // naive string concatenation would truncate at '#': detect it
  const naive = 'file:///' + path.resolve(p).replace(/\\/g, '/');
  assert.throws(() => toNativePath(naive), (e) => e.code === 'PATH_FRAGMENT_LOSS');
  assert.throws(() => assertNoFragmentLoss(naive), (e) => e.code === 'PATH_FRAGMENT_LOSS');
  // writes to '#' dirs work and read back
  writeJsonAtomic(p, { ok: true });
  assert.deepStrictEqual(readJsonWithRecovery(href).data, { ok: true });
  // sanitize keeps '#'
  assert.strictEqual(sanitizeFileName('#5-799-C/编队:1?'), '#5-799-C_编队_1_');
  assert.strictEqual(sanitizeFileName('CON'), '_CON');
  assert.strictEqual(sanitizeFileName('name. '), 'name');
}));
