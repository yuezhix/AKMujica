'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CostRulerClient, WindupRecorder, parseRulerPayload, formatBattleClock, prepareCostRulerConfig,
  resolveCostRulerSidecar, buildSidecarEnv, scaleWindupFrames, upsertWindupRecord, CostRulerSidecar, isInsideAsar,
} = require('../../src/runtime/cost_ruler_bridge');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Server→client unmasked text frame (RFC 6455 §5.2). */
function textFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
  else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); } else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([header, payload]);
}

/** Decode masked client→server frames (enough for text + close). */
function decodeClientFrames(buf) {
  const out = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const opcode = buf[off] & 0x0f;
    let len = buf[off + 1] & 0x7f;
    let p = off + 2;
    if (len === 126) { len = buf.readUInt16BE(p); p += 2; } else if (len === 127) { len = Number(buf.readBigUInt64BE(p)); p += 8; }
    const mask = buf.subarray(p, p + 4); p += 4;
    if (p + len > buf.length) break;
    const data = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) data[i] = buf[p + i] ^ mask[i % 4];
    out.push({ opcode, text: data.toString('utf8') });
    off = p + len;
  }
  return out;
}

/** Minimal local stand-in for ruler-app's ws://127.0.0.1:2606 API. */
function startFakeRuler(onConnection) {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ apiVersion: 2, isRunning: true, currentFrame: 3, totalFramesInCycle: 30, totalElapsedFrames: 2175, battleState: 'in_battle' }));
    });
    let connections = 0;
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'));
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      const received = [];
      socket.on('data', (d) => { for (const f of decodeClientFrames(d)) { if (f.opcode === 8) { try { socket.end(Buffer.from([0x88, 0])); } catch { /* */ } } else received.push(f.text); } });
      connections += 1;
      onConnection({ socket, n: connections, send: (obj) => socket.write(textFrame(typeof obj === 'string' ? obj : JSON.stringify(obj))), received });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ port, url: `ws://127.0.0.1:${port}`, close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }) });
    });
  });
}

function waitFor(emitter, ev, pred = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { emitter.off(ev, h); reject(new Error(`timeout waiting for ${ev}`)); }, timeoutMs);
    function h(x) { if (pred(x)) { clearTimeout(t); emitter.off(ev, h); resolve(x); } }
    emitter.on(ev, h);
  });
}

test('CostRulerClient connects to a real local WebSocket server, parses ticks and auto-reconnects', async () => {
  const conns = [];
  const srv = await startFakeRuler((c) => {
    conns.push(c);
    if (c.n === 1) {
      c.send({ apiVersion: 2, appVersion: '2.3.2', isRunning: true, currentFrame: 10, totalFramesInCycle: 30, totalElapsedFrames: 100, battleState: 'in_battle', cost: 12 });
      c.send({ type: 'snapshot', data: { totalElapsedFrames: 101, cost: 12, isRunning: true } });
      setTimeout(() => c.socket.destroy(), 60); // simulate ruler crash / restart
    } else {
      c.send({ apiVersion: 2, isRunning: true, totalElapsedFrames: 2175, currentFrame: 15, totalFramesInCycle: 30, cost: 23 });
    }
  });
  const client = new CostRulerClient({ url: srv.url, reconnectIntervalMs: 50 });
  const ticks = [];
  client.on('tick', (t) => ticks.push(t));
  try {
    const opened = waitFor(client, 'open');
    client.connect();
    await opened;
    await waitFor(client, 'tick', (t) => t.frame === 101);
    assert.equal(ticks[0].frame, 100);
    assert.equal(ticks[0].cost, 12);
    assert.equal(ticks[0].cycleFrame, 10);
    assert.equal(ticks[0].state, 'in_battle');
    await waitFor(client, 'close');
    await waitFor(client, 'tick', (t) => t.frame === 2175);
    assert.equal(client.connectCount, 2, 'reconnected once');
    assert.equal(client.lastTick.frame, 2175);
    assert.equal(client.lastTick.cost, 23);
    assert.equal(client.connected, true);
    assert.equal(client.requestSnapshot(), true);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(JSON.parse(conns[1].received[0]), { type: 'snapshot' });
    const snap = await client.fetchSnapshot();
    assert.equal(snap.frame, 2175);
  } finally {
    client.close();
    await srv.close();
  }
  assert.equal(client.state, 'closed');
});

test('CostRulerClient keeps retrying while the ruler is not up yet', async () => {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r)); // port now free → connection refused
  const client = new CostRulerClient({ url: `ws://127.0.0.1:${port}`, reconnectIntervalMs: 30 });
  let reconnects = 0;
  let resolveTwo;
  const gotTwo = new Promise((r) => { resolveTwo = r; });
  client.on('reconnecting', () => { reconnects += 1; if (reconnects >= 2) resolveTwo(); });
  client.on('ws-error', () => {});
  client.connect();
  await Promise.race([gotTwo, new Promise((r) => setTimeout(r, 4000))]);
  client.close();
  assert.ok(reconnects >= 2, `expected retries, got ${reconnects}`);
});

test('parseRulerPayload is flexible across ruler payload shapes', () => {
  const a = parseRulerPayload('{"apiVersion":2,"appVersion":"unknown","isRunning":false,"currentFrame":null,"totalFramesInCycle":0,"totalElapsedFrames":0,"activeProfile":null}');
  assert.equal(a.frame, 0);
  assert.equal(a.isRunning, false);
  assert.equal(a.state, 'idle');
  assert.equal(parseRulerPayload({ frame: '42', dp: 7, fps: 30 }).frame, 42);
  assert.equal(parseRulerPayload({ frame: '42', dp: 7 }).cost, 7);
  assert.equal(parseRulerPayload({ payload: { elapsed_frames: 9 } }).frame, 9);
  assert.equal(parseRulerPayload(Buffer.from('{"totalElapsedFrames":5}')).frame, 5);
  assert.equal(parseRulerPayload('not json'), null);
  assert.equal(parseRulerPayload({ type: 'ack' }).frame, null);
  assert.equal(formatBattleClock(2175), '01:12.15');
  assert.equal(formatBattleClock(0), '00:00.00');
});

test('CostRulerClient mock/replay mode emits offline ticks', async () => {
  const client = new CostRulerClient();
  const frames = [];
  client.on('tick', (t) => frames.push(t.frame));
  const ended = waitFor(client, 'mock-end');
  client.startMock({ frames: [10, 11, { totalElapsedFrames: 12, cost: 3 }], fps: 200 });
  await ended;
  assert.deepEqual(frames, [10, 11, 12]);
  assert.equal(client.lastTick.cost, 3);
  const live = new CostRulerClient();
  live.startMock({ startFrame: 2100, fps: 300 });
  await waitFor(live, 'tick', (t) => t.frame >= 2105);
  assert.equal(live.connected, true);
  live.close();
});

test('WindupRecorder computes windupFrames from live ticks with baselineAspd metadata', async () => {
  const client = new CostRulerClient();
  const rec = new WindupRecorder({ client, charId: 'char_1042_phatm2', skillId: 'skchr_phatm2_1', baselineAspd: 115 });
  assert.throws(() => rec.markTrigger(), /no live frame/);
  const firstTick = waitFor(client, 'tick');
  client.startMock({ frames: [1200], fps: 100 });
  await firstTick;
  client.stopMock();
  assert.equal(rec.markTrigger().state, 'armed');
  assert.equal(rec.skillTriggerFrame, 1200);
  client.lastTick = { ...client.lastTick, frame: 1219 };
  const record = rec.markEffect();
  assert.equal(record.windupFrames, 19);
  assert.equal(record.baselineAspd, 115);
  assert.equal(record.skillTriggerFrame, 1200);
  assert.equal(record.effectHitFrame, 1219);
  assert.equal(record.charId, 'char_1042_phatm2');
  assert.equal(record.source, 'ws2606-live');
  assert.ok(!Number.isNaN(Date.parse(record.recordedAt)));
  const pb = rec.commitTo({ name: '#5-799-C', windupFrames: [{ charId: 'char_1042_phatm2', skillId: 'skchr_phatm2_1', windupFrames: 25, baselineAspd: 100 }] });
  assert.equal(pb.windupFrames.length, 1);
  assert.equal(pb.windupFrames[0].windupFrames, 19);
  assert.equal(upsertWindupRecord({}, record).windupFrames.length, 1);
  assert.equal(scaleWindupFrames(20, 100, 200), 10);
  assert.equal(scaleWindupFrames(19, 115, 100), 22);
  const manual = new WindupRecorder({ charId: 'x', skillId: 'y' });
  manual.markTrigger(50);
  assert.throws(() => manual.markEffect(40), /precedes/);
  assert.equal(manual.markEffect(62).windupFrames, 12);
  assert.equal(manual.toRecord().baselineAspd, 100);
});

test('sidecar config forces telemetry/update-check off and preserves user keys', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-ruler-'));
  try {
    const first = prepareCostRulerConfig({ configDir: dir });
    assert.equal(first.existed, false);
    assert.equal(JSON.parse(fs.readFileSync(first.configPath, 'utf8')).telemetry_enabled, false);
    fs.writeFileSync(first.configPath, JSON.stringify({ uuid: 'u', telemetry_enabled: true, active_calibration_profile: 'mumu-1600' }));
    const second = prepareCostRulerConfig({ configDir: dir });
    assert.equal(second.changed, true);
    const cfg = JSON.parse(fs.readFileSync(second.configPath, 'utf8'));
    assert.equal(cfg.telemetry_enabled, false);
    assert.equal(cfg.update_check_enabled, false);
    assert.equal(cfg.active_calibration_profile, 'mumu-1600');
    assert.equal(prepareCostRulerConfig({ configDir: dir }).changed, false);
    fs.writeFileSync(second.configPath, '{broken');
    assert.equal(prepareCostRulerConfig({ configDir: dir }).recoveredFromCorrupt, true);
    const env = buildSidecarEnv(dir, {});
    assert.equal(env.ARKNIGHTS_RULER_CONFIG_PATH, path.join(dir, 'config.json'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('resolveCostRulerSidecar checks assets and never resolves inside app.asar', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-res-'));
  try {
    const asarRes = path.join(root, 'app.asar');
    const rejected = resolveCostRulerSidecar({ resourcesPath: asarRes, devRoot: path.join(root, 'none') });
    assert.equal(rejected.exePath, null);
    assert.equal(rejected.rejected[0].reason, 'inside-app.asar');
    assert.equal(isInsideAsar('C:\\a\\app.asar.unpacked\\x.exe'), false);
    const res = path.join(root, 'resources');
    const dir = path.join(res, 'sidecars', 'cost_ruler');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ruler-app.exe'), '');
    const partial = resolveCostRulerSidecar({ resourcesPath: res, devRoot: path.join(root, 'none') });
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.missingAssets.sort(), ['icons', path.join('ruler', 'locales')].sort());
    fs.mkdirSync(path.join(dir, 'icons'));
    fs.mkdirSync(path.join(dir, 'ruler', 'locales'), { recursive: true });
    const ok = resolveCostRulerSidecar({ resourcesPath: res, devRoot: path.join(root, 'none') });
    assert.equal(ok.ok, true);
    assert.equal(ok.exePath, path.join(dir, 'ruler-app.exe'));
    // managed launch with injected spawn: config written + env + cwd, cleanup on stop()
    const spawned = [];
    const { EventEmitter } = require('node:events');
    const sc = new CostRulerSidecar({ resolved: ok, probeFn: async () => false, spawnFn: (cmd, args, opts) => { const c = new EventEmitter(); c.pid = 4242; c.kill = () => { c.killed = true; c.emit('exit', 0, null); }; spawned.push({ cmd, opts, c }); return c; } });
    const started = await sc.start();
    assert.equal(started.mode, 'managed');
    assert.equal(spawned[0].opts.cwd, dir);
    assert.equal(spawned[0].opts.env.ARKNIGHTS_RULER_CONFIG_DIR, dir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).telemetry_enabled, false);
    sc.stop();
    assert.equal(spawned[0].c.killed, true);
    const ext = new CostRulerSidecar({ resolved: ok, probeFn: async () => true, spawnFn: () => { throw new Error('must not spawn'); } });
    assert.equal((await ext.start()).mode, 'external');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
