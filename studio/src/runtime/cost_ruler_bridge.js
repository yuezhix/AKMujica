'use strict';
/**
 * ArknightsCostBarRuler sidecar manager + ws://127.0.0.1:2606 client + live windup recorder.
 *
 * Protocol notes (ruler-app 2.3.x, apiVersion 2 — inspected from the shipped binary):
 *  - WebSocket server on ws://127.0.0.1:2606/ sends an initial JSON snapshot on connect, then
 *    pushes snapshots; HTTP GET on the same port returns the snapshot JSON ("HTTP snapshot fallback").
 *  - Snapshot fields: apiVersion, appVersion, isRunning, currentFrame (frame inside the cost cycle),
 *    totalFramesInCycle, totalElapsedFrames (battle clock frames = F_now), activeProfile,
 *    battleState, costIsNegative, displayFrame, displayTotal, captureTimestampNs, ...
 *  - Requests are UTF-8 JSON text `{ "type": "snapshot" | ... }`; replies `ack` / error codes.
 *  - Config: config.json (keys include uuid, telemetry_enabled, …). Env overrides:
 *    ARKNIGHTS_RULER_CONFIG_DIR / ARKNIGHTS_RULER_CONFIG_PATH / ARKNIGHTS_RULER_CALIBRATION_DIR /
 *    ARKNIGHTS_RULER_TELEMETRY_IDENTITY_PATH.
 * The parser is deliberately tolerant so future ruler versions / forks keep working.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');

const DEFAULT_RULER_URL = 'ws://127.0.0.1:2606';
const DEFAULT_RECONNECT_MS = 1000;
const FPS = 30;
const SIDECAR_SUBDIR = ['sidecars', 'cost_ruler'];
const RULER_EXE = 'ruler-app.exe';
const REQUIRED_ASSETS = ['icons', path.join('ruler', 'locales')];
/** Privacy defaults written into the sidecar config before every launch. */
const PRIVACY_CONFIG_DEFAULTS = Object.freeze({
  telemetry_enabled: false, // real key in ruler 2.3.x
  // Forward-compatible switches (2.3.x has no update-check key; serde ignores unknown keys).
  update_check_enabled: false,
  check_for_updates: false,
  auto_update: false,
});

// ---------------------------------------------------------------------------
// Sidecar resolution / config
// ---------------------------------------------------------------------------

function isInsideAsar(p) {
  return String(p || '').split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'app.asar');
}

function dirExists(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function fileExists(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

/**
 * Resolve ruler-app.exe in extraResources (packaged) or the dev fallback tree.
 * @returns {{ ok, exePath, dir, missingAssets, candidates, reason? }}
 */
function resolveCostRulerSidecar(options = {}) {
  const resourcesPath = options.resourcesPath !== undefined ? options.resourcesPath : process.resourcesPath;
  const studioRoot = options.devRoot || path.resolve(__dirname, '..', '..');
  const candidates = [];
  if (options.exePath) candidates.push(path.resolve(options.exePath));
  if (resourcesPath) candidates.push(path.join(resourcesPath, ...SIDECAR_SUBDIR, RULER_EXE));
  candidates.push(path.join(studioRoot, 'resources', ...SIDECAR_SUBDIR, RULER_EXE));
  candidates.push(path.join(studioRoot, 'vendor', ...SIDECAR_SUBDIR, RULER_EXE));
  for (const extra of options.extraCandidates || []) candidates.push(path.resolve(extra));
  const rejected = [];
  for (const c of candidates) {
    if (isInsideAsar(c)) { rejected.push({ path: c, reason: 'inside-app.asar' }); continue; }
    if (!fileExists(c)) continue;
    const dir = path.dirname(c);
    const missingAssets = REQUIRED_ASSETS.filter((a) => !dirExists(path.join(dir, a)));
    return { ok: missingAssets.length === 0, exePath: c, dir, missingAssets, candidates, rejected, reason: missingAssets.length ? 'missing-assets' : undefined };
  }
  return { ok: false, exePath: null, dir: null, missingAssets: [], candidates, rejected, reason: 'not-found' };
}

function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/**
 * Merge privacy defaults (telemetry + update check OFF) into the sidecar config.json.
 * Existing user keys (calibration profile, target, overlay position…) are preserved.
 */
function prepareCostRulerConfig(options = {}) {
  const configDir = options.configDir;
  if (!configDir) throw new Error('prepareCostRulerConfig requires configDir');
  fs.mkdirSync(configDir, { recursive: true });
  const configPath = path.join(configDir, 'config.json');
  let config = {};
  let existed = false;
  let recoveredFromCorrupt = false;
  if (fileExists(configPath)) {
    existed = true;
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')) || {};
      if (typeof config !== 'object' || Array.isArray(config)) config = {};
    } catch {
      recoveredFromCorrupt = true;
      fs.copyFileSync(configPath, `${configPath}.corrupt-${Date.now()}.bak`);
      config = {};
    }
  }
  const overrides = { ...PRIVACY_CONFIG_DEFAULTS, ...(options.allowTelemetry ? { telemetry_enabled: !!config.telemetry_enabled } : {}), ...(options.overrides || {}) };
  const changed = !existed || Object.keys(overrides).some((k) => config[k] !== overrides[k]);
  const next = { ...config, ...overrides };
  if (changed) writeFileAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`);
  return { configPath, config: next, changed, existed, recoveredFromCorrupt };
}

function buildSidecarEnv(configDir, baseEnv = process.env) {
  return {
    ...baseEnv,
    ARKNIGHTS_RULER_CONFIG_DIR: configDir,
    ARKNIGHTS_RULER_CONFIG_PATH: path.join(configDir, 'config.json'),
    ARKNIGHTS_RULER_CALIBRATION_DIR: path.join(configDir, 'calibration'),
    ARKNIGHTS_RULER_TELEMETRY_IDENTITY_PATH: path.join(configDir, 'telemetry_identity.json'),
  };
}

function parseWsUrl(url) {
  const u = new URL(url || DEFAULT_RULER_URL);
  return { host: u.hostname, port: Number(u.port) || 80, httpUrl: `http://${u.hostname}:${Number(u.port) || 80}/` };
}

function isPortListening(port, host = '127.0.0.1', timeoutMs = 300) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    let done = false;
    const fin = (v) => { if (!done) { done = true; s.destroy(); resolve(v); } };
    s.setTimeout(timeoutMs, () => fin(false));
    s.once('connect', () => fin(true));
    s.once('error', () => fin(false));
  });
}

/** Managed `ruler-app.exe` child process (never spawned from inside app.asar). */
class CostRulerSidecar extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.spawnFn = options.spawnFn || childProcess.spawn;
    this.url = options.url || DEFAULT_RULER_URL;
    this.child = null;
    this.mode = 'stopped'; // stopped | managed | external
  }

  async start() {
    if (this.child) return { ok: true, mode: this.mode, pid: this.child.pid };
    const { host, port } = parseWsUrl(this.url);
    const probe = this.options.probeFn || isPortListening;
    if (this.options.reuseExisting !== false && await probe(port, host)) {
      // A ruler is already serving 2606 — never start a second instance (frames would fight).
      this.mode = 'external';
      this.emit('external', { port });
      return { ok: true, mode: 'external' };
    }
    const resolved = this.options.resolved || resolveCostRulerSidecar(this.options);
    if (!resolved.exePath) return { ok: false, mode: 'stopped', reason: resolved.reason, resolved };
    if (resolved.missingAssets && resolved.missingAssets.length && !this.options.ignoreMissingAssets) {
      return { ok: false, mode: 'stopped', reason: 'missing-assets', resolved };
    }
    const configDir = this.options.configDir || resolved.dir;
    const cfg = prepareCostRulerConfig({ configDir, allowTelemetry: this.options.allowTelemetry, overrides: this.options.configOverrides });
    const child = this.spawnFn(resolved.exePath, this.options.args || [], {
      cwd: resolved.dir,
      env: buildSidecarEnv(configDir, this.options.env || process.env),
      stdio: 'ignore',
      windowsHide: false,
      detached: false,
    });
    this.child = child;
    this.mode = 'managed';
    child.once('exit', (code, signal) => { if (this.child === child) { this.child = null; this.mode = 'stopped'; } this.emit('exit', { code, signal }); });
    child.once('error', (err) => this.emit('sidecar-error', err));
    this.emit('started', { pid: child.pid, exePath: resolved.exePath, configPath: cfg.configPath });
    return { ok: true, mode: 'managed', pid: child.pid, exePath: resolved.exePath, config: cfg };
  }

  stop() {
    const child = this.child;
    this.child = null;
    if (!child) { this.mode = 'stopped'; return; }
    this.mode = 'stopped';
    try { child.kill(); } catch { /* ignore */ }
    if (process.platform === 'win32' && child.pid && !this.options.spawnFn) {
      // ruler-app spawns worker processes; make sure the whole tree goes away.
      try { childProcess.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    }
  }

  /** Bind cleanup to Electron app + Node process exit. */
  attachToApp(app) {
    const stop = () => this.stop();
    if (app && app.on) { app.on('before-quit', stop); app.on('will-quit', stop); }
    process.once('exit', stop);
    return stop;
  }
}

// ---------------------------------------------------------------------------
// Payload parsing
// ---------------------------------------------------------------------------

function firstFinite(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

/** Parse a ruler JSON payload (string/Buffer/object) into a normalized tick. */
function parseRulerPayload(data) {
  let obj = data;
  if (Buffer.isBuffer(obj) || obj instanceof ArrayBuffer) obj = Buffer.from(obj).toString('utf8');
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  let body = obj;
  for (const k of ['snapshot', 'data', 'payload', 'state']) {
    if (body[k] && typeof body[k] === 'object' && !Array.isArray(body[k])) { body = { ...body, ...body[k] }; }
  }
  const frame = firstFinite(body, ['totalElapsedFrames', 'elapsedFrames', 'elapsed_frames', 'battleFrame', 'frame', 'frameIndex', 'f', 'currentFrame']);
  const cost = firstFinite(body, ['cost', 'dp', 'currentCost', 'costValue', 'deployPoint']);
  const fps = firstFinite(body, ['fps', 'gameFps', 'requiredFps']) || FPS;
  let state = body.battleState || body.battle_state || (typeof obj.state === 'string' ? obj.state : null) || body.status || null;
  const isRunning = typeof body.isRunning === 'boolean' ? body.isRunning : (frame != null);
  if (!state) state = isRunning ? 'running' : 'idle';
  return {
    type: typeof obj.type === 'string' ? obj.type : 'snapshot',
    frame: frame == null ? null : Math.round(frame),
    cost,
    fps,
    state,
    isRunning,
    cycleFrame: firstFinite(body, ['currentFrame', 'logicalFrame', 'logical_frame']),
    cycleTotal: firstFinite(body, ['totalFramesInCycle', 'total_frames_in_cycle']),
    costIsNegative: !!body.costIsNegative,
    apiVersion: firstFinite(body, ['apiVersion']),
    receivedAt: Date.now(),
    raw: obj,
  };
}

/** 2175 → "01:12.15" (mm:ss.ff at 30 FPS). */
function formatBattleClock(frame, fps = FPS) {
  if (!Number.isFinite(frame)) return '--:--.--';
  const f = Math.max(0, Math.round(frame));
  const sec = Math.floor(f / fps);
  const ff = f % fps;
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(Math.floor(sec / 60))}:${p2(sec % 60)}.${p2(ff)}`;
}

// ---------------------------------------------------------------------------
// WebSocket client
// ---------------------------------------------------------------------------

class CostRulerClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.url = options.url || DEFAULT_RULER_URL;
    this.reconnectIntervalMs = Number.isFinite(options.reconnectIntervalMs) ? options.reconnectIntervalMs : DEFAULT_RECONNECT_MS;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.autoReconnect = options.autoReconnect !== false;
    this.ws = null;
    this.state = 'idle'; // idle | connecting | open | closed | mock
    this.lastTick = null;
    this.connectCount = 0;
    this.closedByUser = false;
    this._reconnectTimer = null;
    this._mockTimer = null;
  }

  get connected() { return this.state === 'open' || this.state === 'mock'; }

  connect() {
    if (!this.WebSocketImpl) throw new Error('No WebSocket implementation available (need Node 22+ / Electron 35 or WebSocketImpl)');
    this.closedByUser = false;
    if (this.ws && (this.state === 'open' || this.state === 'connecting')) return this;
    this.state = 'connecting';
    let ws;
    try {
      ws = new this.WebSocketImpl(this.url);
    } catch (err) {
      this.emit('ws-error', err);
      this._scheduleReconnect();
      return this;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.state = 'open';
      this.connectCount += 1;
      this.emit('open', { url: this.url, connectCount: this.connectCount });
    };
    ws.onmessage = (ev) => this._handleMessage(ev && ev.data !== undefined ? ev.data : ev);
    ws.onerror = (ev) => {
      if (this.ws !== ws) return;
      this.emit('ws-error', ev && ev.error ? ev.error : new Error('websocket error'));
      // Node 22.16 (Electron 35) undici WebSocket fires `error` without `close` on handshake refusal.
      if (this.state === 'connecting') {
        this.ws = null;
        this.state = 'closed';
        try { ws.close(); } catch { /* ignore */ }
        this._scheduleReconnect();
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const wasOpen = this.state === 'open';
      this.state = 'closed';
      this.emit('close', { code: ev && ev.code, wasOpen });
      this._scheduleReconnect();
    };
    return this;
  }

  _scheduleReconnect() {
    if (this.closedByUser || !this.autoReconnect || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.closedByUser) { this.emit('reconnecting', { url: this.url }); this.connect(); }
    }, this.reconnectIntervalMs);
  }

  async _handleMessage(data) {
    let payload = data;
    if (payload && typeof payload.text === 'function' && !(typeof payload === 'string')) payload = await payload.text(); // Blob
    const tick = parseRulerPayload(payload);
    if (!tick) { this.emit('message', payload); return; }
    this.emit('message', tick.raw);
    if (tick.frame != null) {
      this.lastTick = tick;
      this.emit('tick', tick);
    } else {
      this.emit('status', tick);
    }
  }

  send(obj) {
    if (!this.ws || this.state !== 'open') return false;
    this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
    return true;
  }

  requestSnapshot() { return this.send({ type: 'snapshot' }); }

  /** One-shot HTTP snapshot query (ruler's HTTP fallback on the same port). */
  fetchSnapshot(timeoutMs = 1000) {
    const { httpUrl } = parseWsUrl(this.url);
    return new Promise((resolve, reject) => {
      const req = http.get(httpUrl, { timeout: timeoutMs }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          const tick = parseRulerPayload(body);
          if (!tick) { reject(new Error('invalid snapshot JSON')); return; }
          if (tick.frame != null) this.lastTick = tick;
          resolve(tick);
        });
      });
      req.on('timeout', () => req.destroy(new Error('snapshot timeout')));
      req.on('error', reject);
    });
  }

  /** Offline dry-run: emit synthetic 30 FPS ticks (or replay a scripted list). */
  startMock(opts = {}) {
    this.stopMock();
    const fps = opts.fps || FPS;
    const speed = opts.speed || 1;
    const frames = Array.isArray(opts.frames) ? opts.frames.slice() : null;
    let frame = Number.isFinite(opts.startFrame) ? opts.startFrame : 0;
    let cost = Number.isFinite(opts.startCost) ? opts.startCost : 10;
    let idx = 0;
    const endFrame = Number.isFinite(opts.endFrame) ? opts.endFrame : null;
    this.state = 'mock';
    this.emit('open', { url: 'mock://cost-ruler', mock: true });
    const step = () => {
      let tick;
      if (frames) {
        if (idx >= frames.length) {
          if (opts.loop) idx = 0; else { this.stopMock(); this.emit('mock-end'); return; }
        }
        const item = frames[idx++];
        tick = typeof item === 'number' ? { totalElapsedFrames: item, isRunning: true } : item;
      } else {
        if (endFrame != null && frame > endFrame) frame = Number.isFinite(opts.startFrame) ? opts.startFrame : 0;
        if (frame % FPS === 0) cost = Math.min(99, cost + 1);
        tick = { apiVersion: 2, isRunning: true, totalElapsedFrames: frame, currentFrame: frame % FPS, totalFramesInCycle: FPS, cost, battleState: 'in_battle', fps };
        frame += 1;
      }
      this._handleMessage(JSON.stringify(tick));
    };
    const interval = Math.max(1, Math.round(1000 / (fps * speed)));
    this._mockTimer = setInterval(step, interval);
    if (opts.immediate !== false) step();
    return this;
  }

  stopMock() {
    if (this._mockTimer) { clearInterval(this._mockTimer); this._mockTimer = null; }
    if (this.state === 'mock') this.state = 'idle';
  }

  close() {
    this.closedByUser = true;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this.stopMock();
    const ws = this.ws;
    this.ws = null;
    this.state = 'closed';
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
  }
}

// ---------------------------------------------------------------------------
// Live 1-click windup-frame recorder
// ---------------------------------------------------------------------------

/** Scale a recorded windup to another attack speed (Arknights: duration ∝ 100/ASPD). */
function scaleWindupFrames(windupFrames, baselineAspd, currentAspd) {
  if (!Number.isFinite(windupFrames) || !(baselineAspd > 0) || !(currentAspd > 0)) return windupFrames;
  return Math.max(0, Math.round(windupFrames * (baselineAspd / currentAspd)));
}

class WindupRecorder extends EventEmitter {
  constructor(options = {}) {
    super();
    this.client = options.client || null;
    this.fps = options.fps || FPS;
    this.setTarget(options);
    this.reset();
  }

  setTarget({ charId, skillId, baselineAspd, label } = {}) {
    if (charId !== undefined) this.charId = charId;
    if (skillId !== undefined) this.skillId = skillId;
    if (label !== undefined) this.label = label;
    if (baselineAspd !== undefined) this.baselineAspd = Number(baselineAspd);
    if (!(this.baselineAspd > 0)) this.baselineAspd = 100;
    return this;
  }

  reset() {
    this.state = 'idle';
    this.skillTriggerFrame = null;
    this.effectHitFrame = null;
    this.record = null;
    this.emit('state', this.snapshot());
  }

  _frameNow(explicit) {
    if (Number.isFinite(explicit)) return Math.round(explicit);
    const t = this.client && this.client.lastTick;
    if (t && Number.isFinite(t.frame)) return t.frame;
    throw new Error('no live frame from ws:2606 (connect the cost ruler or pass a frame)');
  }

  /** Click 1 — 「标记起手」 */
  markTrigger(frame) {
    this.skillTriggerFrame = this._frameNow(frame);
    this.effectHitFrame = null;
    this.record = null;
    this.state = 'armed';
    this.emit('state', this.snapshot());
    return this.snapshot();
  }

  /** Click 2 — 「标记生效」 */
  markEffect(frame) {
    if (this.skillTriggerFrame == null) throw new Error('mark skill trigger first');
    const hit = this._frameNow(frame);
    if (hit < this.skillTriggerFrame) throw new Error(`effect frame ${hit} precedes trigger frame ${this.skillTriggerFrame}`);
    this.effectHitFrame = hit;
    this.state = 'complete';
    this.record = this.toRecord();
    this.emit('state', this.snapshot());
    this.emit('record', this.record);
    return this.record;
  }

  get windupFrames() {
    return this.skillTriggerFrame != null && this.effectHitFrame != null ? this.effectHitFrame - this.skillTriggerFrame : null;
  }

  /** Normalized calibration record, ready for playbook / .akpack `windupFrames[]`. */
  toRecord() {
    if (this.windupFrames == null) throw new Error('recording incomplete');
    return {
      charId: this.charId || null,
      skillId: this.skillId || null,
      label: this.label || undefined,
      windupFrames: this.windupFrames,
      baselineAspd: this.baselineAspd,
      skillTriggerFrame: this.skillTriggerFrame,
      effectHitFrame: this.effectHitFrame,
      windupSeconds: Number((this.windupFrames / this.fps).toFixed(3)),
      fps: this.fps,
      source: this.client ? 'ws2606-live' : 'manual',
      recordedAt: new Date().toISOString(),
    };
  }

  /** Click 3 — 「回写主台」: upsert into a playbook-like object (returns a new object). */
  commitTo(playbook = {}) {
    const rec = this.record || this.toRecord();
    return upsertWindupRecord(playbook, rec);
  }

  snapshot() {
    return { state: this.state, charId: this.charId || null, skillId: this.skillId || null, label: this.label || null, baselineAspd: this.baselineAspd, skillTriggerFrame: this.skillTriggerFrame, effectHitFrame: this.effectHitFrame, windupFrames: this.windupFrames };
  }
}

function upsertWindupRecord(container = {}, rec) {
  const list = Array.isArray(container.windupFrames) ? container.windupFrames.slice() : [];
  const i = list.findIndex((r) => r && r.charId === rec.charId && r.skillId === rec.skillId);
  const clean = { charId: rec.charId, skillId: rec.skillId, windupFrames: rec.windupFrames, baselineAspd: rec.baselineAspd, recordedAt: rec.recordedAt, skillTriggerFrame: rec.skillTriggerFrame, effectHitFrame: rec.effectHitFrame, source: rec.source };
  if (i >= 0) list[i] = clean; else list.push(clean);
  return { ...container, windupFrames: list };
}

module.exports = {
  DEFAULT_RULER_URL,
  DEFAULT_RECONNECT_MS,
  FPS,
  RULER_EXE,
  REQUIRED_ASSETS,
  PRIVACY_CONFIG_DEFAULTS,
  isInsideAsar,
  resolveCostRulerSidecar,
  prepareCostRulerConfig,
  buildSidecarEnv,
  parseWsUrl,
  isPortListening,
  CostRulerSidecar,
  parseRulerPayload,
  formatBattleClock,
  CostRulerClient,
  scaleWindupFrames,
  WindupRecorder,
  upsertWindupRecord,
};
