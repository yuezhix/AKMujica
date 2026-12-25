'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const {
  PersistentAdbSession, AutoPauseScheduler, detectAdjacentPauses, detectMumuAdb, candidateAdbPaths,
  parseAdbDevices, listMumuInstances, buildPauseCommand, parseRegistryOutput, parseWmSize,
  mumuInstanceIndexFromPort, MIN_PAUSE_INTERVAL_FRAMES, MumuAutoPauseController,
} = require('../../src/runtime/mumu_adb');

class FakeChild extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.pid = 1000 + id;
    this.exitCode = null;
    this.killed = false;
    this.writes = [];
    const self = this;
    this.stdin = new Writable({ write(chunk, _enc, cb) { self.writes.push(String(chunk)); if (String(chunk) === 'exit\n') setImmediate(() => self.crash(0)); cb(); } });
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
  }
  crash(code = 1) { if (this.exitCode != null) return; this.exitCode = code; this.emit('exit', code, null); }
  kill() { this.killed = true; this.crash(null); return true; }
}

function fakeSpawner() {
  const children = [];
  const calls = [];
  const spawnFn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); const c = new FakeChild(children.length); children.push(c); return c; };
  return { spawnFn, children, calls };
}

test('PersistentAdbSession reuses ONE long-lived adb shell across many pauses', () => {
  const sp = fakeSpawner();
  const s = new PersistentAdbSession({ adbPath: 'C:\\MuMu\\shell\\adb.exe', serial: '127.0.0.1:16384', spawnFn: sp.spawnFn });
  s.start();
  for (let i = 0; i < 5; i += 1) s.pause({ i });
  assert.equal(s.spawnCount, 1);
  assert.equal(sp.calls.length, 1);
  assert.deepEqual(sp.calls[0].args, ['-s', '127.0.0.1:16384', 'shell']);
  assert.equal(sp.calls[0].cmd, 'C:\\MuMu\\shell\\adb.exe');
  assert.deepEqual(sp.children[0].writes, Array(5).fill('input keyevent 111\n'));
  assert.equal(s.sentCount, 5);
});

test('PersistentAdbSession lazily starts on first pause and recovers after unexpected exit', async () => {
  const sp = fakeSpawner();
  const s = new PersistentAdbSession({ serial: '127.0.0.1:16416', spawnFn: sp.spawnFn, restartDelayMs: 0, pause: { mode: 'tap', resolution: { width: 1600, height: 900 } } });
  s.pause();
  assert.equal(s.spawnCount, 1);
  const restarted = new Promise((r) => s.once('restart', r));
  sp.children[0].crash(1);
  await restarted;
  assert.equal(s.spawnCount, 2);
  assert.ok(s.isAlive);
  s.pause();
  s.pause();
  assert.equal(s.spawnCount, 2, 'no extra spawn after recovery');
  assert.deepEqual(sp.children[1].writes, ['input tap 1500 58\n', 'input tap 1500 58\n']);
  await s.close();
  assert.equal(s.isAlive, false);
  assert.equal(s.spawnCount, 2, 'clean close must not trigger restart');
  assert.ok(sp.children[1].writes.includes('exit\n'));
  assert.throws(() => s.pause(), /closed/);
});

test('PersistentAdbSession restarts with delay and stops after maxRestarts', async () => {
  const sp = fakeSpawner();
  const s = new PersistentAdbSession({ serial: 'x', spawnFn: sp.spawnFn, restartDelayMs: 5, maxRestarts: 1 });
  s.start();
  const r = new Promise((res) => s.once('restart', res));
  sp.children[0].crash();
  await r;
  const gaveUp = new Promise((res) => s.once('give-up', res));
  sp.children[1].crash();
  await gaveUp;
  assert.equal(s.spawnCount, 2);
});

test('buildPauseCommand keyevent / scaled tap / raw', () => {
  assert.equal(buildPauseCommand(), 'input keyevent 111');
  assert.equal(buildPauseCommand({ mode: 'tap' }), 'input tap 1800 70');
  assert.equal(buildPauseCommand({ mode: 'tap', resolution: { width: 1280, height: 720 } }), 'input tap 1200 47');
  assert.equal(buildPauseCommand({ mode: 'tap', x: 10.4, y: 20.6 }), 'input tap 10 21');
  assert.equal(buildPauseCommand({ mode: 'raw', command: 'input keyevent 4' }), 'input keyevent 4');
  assert.throws(() => buildPauseCommand({ mode: 'nope' }));
  assert.deepEqual(parseWmSize('Physical size: 1080x1920\nOverride size: 900x1600'), { width: 1600, height: 900 });
});

test('AutoPauseScheduler fires at F_target - pauseLeadFrames exactly once', () => {
  const fired = [];
  const sch = new AutoPauseScheduler({ nodes: [{ id: 'p1', frame: 100 }, { id: 'p2', frame: 200 }], pauseLeadFrames: 1, trigger: (n, f) => fired.push([n.id, f]) });
  for (let f = 90; f <= 210; f += 1) sch.tick(f);
  assert.deepEqual(fired, [['p1', 99], ['p2', 199]]);
  const sch3 = new AutoPauseScheduler({ nodes: [{ frame: 50 }], pauseLeadFrames: 3, trigger: (n, f) => fired.push(['lead3', f]) });
  for (let f = 40; f < 60; f += 1) sch3.tick(f);
  assert.deepEqual(fired.at(-1), ['lead3', 47]);
});

test('AutoPauseScheduler 5-frame debounce lock prevents double triggers', () => {
  assert.equal(MIN_PAUSE_INTERVAL_FRAMES, 5);
  const fired = [];
  const debounced = [];
  const sch = new AutoPauseScheduler({ nodes: [{ id: 'a', frame: 100 }, { id: 'b', frame: 103 }, { id: 'c', frame: 105 }], trigger: (n) => fired.push(n.id) });
  sch.on('debounced', (e) => debounced.push(e.node.id));
  for (let f = 95; f < 120; f += 1) sch.tick(f);
  // a fires @99; b (fireAt 102, 3f later) is locked; c (fireAt 104, 5f later) is allowed
  assert.deepEqual(fired, ['a', 'c']);
  assert.deepEqual(debounced, ['b']);
  // same frame repeated (ruler resends identical frame) never re-fires
  const once = [];
  const s2 = new AutoPauseScheduler({ nodes: [{ frame: 10 }], trigger: () => once.push(1) });
  s2.tick(9); s2.tick(9); s2.tick(10); s2.tick(11);
  assert.equal(once.length, 1);
});

test('AutoPauseScheduler routes triggers through a PersistentAdbSession (spawn count stays 1)', () => {
  const sp = fakeSpawner();
  const session = new PersistentAdbSession({ serial: '127.0.0.1:16384', spawnFn: sp.spawnFn });
  const sch = new AutoPauseScheduler({ session, nodes: [{ frame: 30 }, { frame: 60 }, { frame: 90 }, { frame: 120 }] });
  for (let f = 0; f <= 130; f += 1) sch.tick(f);
  assert.equal(session.spawnCount, 1);
  assert.equal(sp.children[0].writes.length, 4);
});

test('adjacent <5f auto-pause nodes are flagged ADJACENT_PAUSE_LT_5F', () => {
  const nodes = [{ id: 'x', frame: 300 }, { id: 'y', frame: 304 }, { id: 'z', frame: 309 }, { id: 'w', frame: 400 }, { id: 'off', frame: 401, autoPause: false }];
  const w = detectAdjacentPauses(nodes);
  assert.equal(w.length, 1);
  assert.deepEqual({ code: w[0].code, a: w[0].frameA, b: w[0].frameB, gap: w[0].gap }, { code: 'ADJACENT_PAUSE_LT_5F', a: 300, b: 304, gap: 4 });
  assert.match(w[0].advice, /划火柴\/AFA/);
  const sch = new AutoPauseScheduler({ nodes });
  assert.equal(sch.nodes.find((n) => n.id === 'x').warning, 'ADJACENT_PAUSE_LT_5F');
  assert.equal(sch.nodes.find((n) => n.id === 'y').warning, 'ADJACENT_PAUSE_LT_5F');
  assert.equal(sch.nodes.find((n) => n.id === 'z').warning, undefined, 'gap of exactly 5 is OK');
  assert.equal(sch.nodes.some((n) => n.id === 'off'), false);
});

test('AutoPauseScheduler: mid-battle join skips stale nodes, rewind re-arms, disarm skips', () => {
  const fired = [];
  const missed = [];
  const sch = new AutoPauseScheduler({ nodes: [{ id: 'old', frame: 100 }, { id: 'new', frame: 500 }], trigger: (n) => fired.push(n.id) });
  sch.on('missed', (e) => missed.push(e.node.id));
  sch.tick(300);
  for (let f = 301; f < 510; f += 1) sch.tick(f);
  assert.deepEqual(missed, ['old']);
  assert.deepEqual(fired, ['new']);
  sch.tick(0); // battle restarted
  for (let f = 1; f < 510; f += 1) sch.tick(f);
  assert.deepEqual(fired, ['new', 'old', 'new']);
  sch.arm(false);
  sch.tick(0);
  for (let f = 1; f < 510; f += 1) sch.tick(f);
  assert.equal(fired.length, 3);
  assert.equal(sch.getUpcoming(0, 5).length, 2);
});

test('detectMumuAdb: manual override, env var, registry, common paths', async () => {
  const fake = new Set(['D:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell\\adb.exe']);
  const r = await detectMumuAdb({ env: {}, registry: false, existsFn: (p) => fake.has(p) });
  assert.equal(r.adbPath, 'D:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell\\adb.exe');
  assert.equal(r.source, 'common-path');
  const r2 = await detectMumuAdb({ env: { MUMU_ADB_PATH: 'E:\\Emu\\MuMu' }, registry: false, existsFn: (p) => p === 'E:\\Emu\\MuMu\\shell\\adb.exe' || fake.has(p) });
  assert.equal(r2.source, 'env:MUMU_ADB_PATH');
  const r3 = await detectMumuAdb({ adbPath: 'F:\\x\\adb.exe', env: {}, registry: false, existsFn: (p) => p === 'F:\\x\\adb.exe' });
  assert.equal(r3.source, 'manual');
  const regOut = '\r\nHKEY_LOCAL_MACHINE\\...\\MuMuPlayer-12.0\r\n    UninstallString    REG_SZ    "G:\\Games\\MuMu Player 12\\uninstall.exe"\r\n';
  const execFileFn = (file, args, opts, cb) => (args[1].includes('WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MuMuPlayer-12.0') ? cb(null, regOut, '') : cb(new Error('missing'), '', ''));
  const r4 = await detectMumuAdb({ env: {}, platform: 'win32', execFileFn, existsFn: (p) => p === 'G:\\Games\\MuMu Player 12\\nx_main\\adb.exe' });
  assert.equal(r4.adbPath, 'G:\\Games\\MuMu Player 12\\nx_main\\adb.exe');
  assert.equal(r4.source, 'registry');
  const none = await detectMumuAdb({ env: {}, registry: false, existsFn: () => false });
  assert.equal(none.adbPath, null);
  assert.equal(none.fallback, 'adb');
  const c = candidateAdbPaths({ env: {} });
  assert.ok(c.includes('C:\\Program Files\\Netease\\MuMuPlayer-12.0\\shell\\adb.exe'));
  assert.ok(c.includes('C:\\Program Files\\Netease\\MuMuPlayerGlobal-12.0\\shell\\adb.exe'));
  assert.ok(c.some((p) => p.includes('MuMuNxMain')));
  assert.deepEqual(parseRegistryOutput('    InstallLocation    REG_SZ    C:\\MuMu\r\n    DisplayIcon    REG_SZ    C:\\MuMu\\a.exe,0'), ['C:\\MuMu', 'C:\\MuMu\\a.exe']);
});

test('listMumuInstances merges adb devices with probed MuMu ports', async () => {
  assert.deepEqual(parseAdbDevices('List of devices attached\r\n127.0.0.1:16384\tdevice\r\nemulator-5554\toffline\r\n\r\n'), [
    { serial: '127.0.0.1:16384', status: 'device' }, { serial: 'emulator-5554', status: 'offline' }]);
  let connected = false;
  const execFileFn = (file, args, opts, cb) => {
    if (args[0] === 'connect') { connected = true; return cb(null, 'connected to 127.0.0.1:16416', ''); }
    const out = `List of devices attached\n127.0.0.1:16384\tdevice\n${connected ? '127.0.0.1:16416\tdevice\n' : ''}`;
    return cb(null, out, '');
  };
  const list = await listMumuInstances({ adbPath: 'adb.exe', execFileFn, probePort: async (p) => p === 16416 || p === 16448 });
  assert.deepEqual(list.map((d) => [d.serial, d.status]), [['127.0.0.1:16384', 'device'], ['127.0.0.1:16416', 'device'], ['127.0.0.1:16448', 'port-open']]);
  assert.equal(list[1].label, 'MuMu 12 #1 (16416)');
  assert.equal(mumuInstanceIndexFromPort(16480), 3);
  assert.equal(mumuInstanceIndexFromPort(7555), null);
});

test('MumuAutoPauseController wires selection + scheduler + persistent session', async () => {
  const sp = fakeSpawner();
  const ctl = new MumuAutoPauseController({ adbPath: 'adb.exe', spawnFn: sp.spawnFn, nodes: [{ frame: 20 }, { frame: 22 }] });
  assert.equal(ctl.status().scheduler.warnings.length, 1);
  await ctl.selectInstance('127.0.0.1:16384');
  const trig = [];
  ctl.on('trigger', (e) => trig.push(e.frame));
  for (let f = 0; f < 30; f += 1) ctl.onFrame(f);
  assert.deepEqual(trig, [19]);
  assert.equal(ctl.status().connected, true);
  await ctl.close();
  assert.equal(sp.calls.length, 1);
});
