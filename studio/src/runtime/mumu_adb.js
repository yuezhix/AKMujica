'use strict';
/**
 * MuMu 12 detector + persistent ADB shell auto-pause controller.
 *
 * Design notes (engineering report §4.4):
 *  - Everything runs with normal user rights (asInvoker). MuMu's bundled adb.exe needs no UAC.
 *  - ONE long-lived `adb -s <serial> shell` child per instance; pause input is written to its
 *    stdin so no per-pause `spawn("adb.exe")` cold start (100-200 ms / 3-6 frames of jitter).
 *  - AutoPauseScheduler fires at `F_now >= F_target - pauseLeadFrames` with a 5-frame debounce
 *    lock, because a second pause input inside the lock would *un*-pause the game.
 *  - All process / filesystem / network access is injectable for deterministic tests.
 */
const childProcess = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const winPath = require('node:path').win32;
const { EventEmitter } = require('node:events');

const FPS = 30;
const MIN_PAUSE_INTERVAL_FRAMES = 5;
const DEFAULT_PAUSE_LEAD_FRAMES = 1;
const DEFAULT_LATE_TOLERANCE_FRAMES = 3;
const KEYCODE_ESCAPE = 111;
const MUMU_BASE_PORT = 16384;
const MUMU_PORT_STEP = 32;
const MUMU_PORTS = Object.freeze([16384, 16416, 16448, 16480, 7555]);
const ADJACENT_PAUSE_WARNING = 'ADJACENT_PAUSE_LT_5F';
const ADJACENT_PAUSE_ADVICE = '建议配合划火柴/AFA过帧';
/** Arknights pause button on a 16:9 canvas (≈ 1800,70 @ 1920x1080). */
const DEFAULT_PAUSE_TAP_RATIO = Object.freeze({ x: 0.9375, y: 0.0648 });

const MUMU_FOLDER_NAMES = ['MuMuPlayer-12.0', 'MuMuPlayerGlobal-12.0', 'MuMu Player 12', 'MuMuPlayer', 'MuMuNxMain'];
const MUMU_ADB_SUBPATHS = ['shell\\adb.exe', 'nx_main\\adb.exe', 'nx_device\\12.0\\shell\\adb.exe', 'adb.exe'];
const INSTALL_PARENT_DIRS = ['Program Files\\Netease', 'Program Files (x86)\\Netease', 'Netease', 'Program Files', ''];
const REGISTRY_KEYS = [
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MuMuPlayer-12.0',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MuMuPlayer-12.0',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MuMuPlayerGlobal-12.0',
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MuMuPlayer-12.0',
  'HKCU\\Software\\Netease\\MuMuPlayer-12.0',
];

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function defaultExists(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/** Expand an install dir / adb.exe path into the adb.exe candidates it implies. */
function expandAdbCandidates(p) {
  if (!p) return [];
  const clean = String(p).trim().replace(/^"+|"+$/g, '');
  if (!clean) return [];
  if (/\.exe$/i.test(clean)) {
    if (/adb\.exe$/i.test(clean)) return [clean];
    // e.g. UninstallString / MuMuPlayer.exe → look around its folder (and its parent)
    const dir = winPath.dirname(clean);
    return [...expandAdbCandidates(dir), ...expandAdbCandidates(winPath.dirname(dir))];
  }
  return MUMU_ADB_SUBPATHS.map((sub) => winPath.join(clean, sub));
}

/** Ordered, de-duplicated adb.exe candidate list (manual override and env first). */
function candidateAdbPaths(options = {}) {
  const env = options.env || process.env;
  const drives = options.drives || ['C', 'D', 'E', 'F'];
  const out = [];
  const push = (p) => { if (p && !out.some((x) => x.toLowerCase() === p.toLowerCase())) out.push(p); };
  for (const p of expandAdbCandidates(options.adbPath)) push(p);
  for (const p of expandAdbCandidates(env.MUMU_ADB_PATH)) push(p);
  for (const p of expandAdbCandidates(env.MUMU_INSTALL_DIR)) push(p);
  for (const p of options.extraInstallDirs || []) for (const c of expandAdbCandidates(p)) push(c);
  for (const drive of drives) {
    for (const parent of INSTALL_PARENT_DIRS) {
      for (const folder of MUMU_FOLDER_NAMES) {
        const root = winPath.join(`${drive}:\\`, parent, folder);
        for (const sub of MUMU_ADB_SUBPATHS) push(winPath.join(root, sub));
      }
    }
  }
  return out;
}

function execFileP(execFileFn, file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFileFn(file, args, { windowsHide: true, timeout: opts.timeoutMs || 5000, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); return; }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** Parse `reg query` output → install directories / exe paths. */
function parseRegistryOutput(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(InstallLocation|InstallDir|InstallPath|UninstallString|DisplayIcon|Path)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
    if (!m) continue;
    let v = m[2].trim();
    const quoted = v.match(/^"([^"]+)"/);
    if (quoted) v = quoted[1];
    v = v.replace(/,\d+$/, '');
    if (v) out.push(v);
  }
  return out;
}

/** Optional registry helper (Windows only, read-only `reg query`). */
async function queryRegistryInstallPaths(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return [];
  const execFileFn = options.execFileFn || childProcess.execFile;
  const found = [];
  for (const key of options.keys || REGISTRY_KEYS) {
    try {
      const { stdout } = await execFileP(execFileFn, 'reg', ['query', key], { timeoutMs: 3000 });
      found.push(...parseRegistryOutput(stdout));
    } catch { /* key missing → ignore */ }
  }
  return found;
}

/**
 * Locate MuMu 12's bundled adb.exe.
 * @returns {Promise<{adbPath: string|null, source: string, candidates: string[]}>}
 */
async function detectMumuAdb(options = {}) {
  const existsFn = options.existsFn || defaultExists;
  const env = options.env || process.env;
  const tagged = [];
  for (const p of expandAdbCandidates(options.adbPath)) tagged.push([p, 'manual']);
  for (const p of expandAdbCandidates(env.MUMU_ADB_PATH)) tagged.push([p, 'env:MUMU_ADB_PATH']);
  if (options.registry !== false) {
    const reg = await queryRegistryInstallPaths(options);
    for (const r of reg) for (const p of expandAdbCandidates(r)) tagged.push([p, 'registry']);
  }
  for (const p of candidateAdbPaths({ ...options, adbPath: null, env: { ...env, MUMU_ADB_PATH: '' } })) tagged.push([p, 'common-path']);
  const candidates = tagged.map(([p]) => p);
  for (const [p, source] of tagged) {
    if (existsFn(p)) return { adbPath: p, source, candidates };
  }
  if (options.allowPathAdb !== false) return { adbPath: null, source: 'not-found', candidates, fallback: 'adb' };
  return { adbPath: null, source: 'not-found', candidates };
}

// ---------------------------------------------------------------------------
// Instances
// ---------------------------------------------------------------------------

function parseAdbDevices(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^List of devices/i.test(line) || line.startsWith('*')) continue;
    const m = line.match(/^(\S+)\s+(device|offline|unauthorized|no permissions|recovery|bootloader|sideload|host|authorizing|connecting)\b/i);
    if (m) out.push({ serial: m[1], status: m[2].toLowerCase() });
  }
  return out;
}

function portFromSerial(serial) {
  const m = String(serial || '').match(/:(\d+)$/);
  if (m) return Number(m[1]);
  const e = String(serial || '').match(/^emulator-(\d+)$/);
  return e ? Number(e[1]) + 1 : null;
}

function mumuInstanceIndexFromPort(port) {
  if (!Number.isInteger(port) || port < MUMU_BASE_PORT) return null;
  const off = port - MUMU_BASE_PORT;
  return off % MUMU_PORT_STEP === 0 ? off / MUMU_PORT_STEP : null;
}

function labelForSerial(serial) {
  const port = portFromSerial(serial);
  const idx = mumuInstanceIndexFromPort(port);
  if (idx !== null) return `MuMu 12 #${idx} (${port})`;
  if (port === 7555) return 'MuMu 6/旧版 (7555)';
  if (/^emulator-/.test(serial)) return `模拟器 ${serial}`;
  return `ADB ${serial}`;
}

function probeTcpPort(port, host = '127.0.0.1', timeoutMs = 300) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

/**
 * List selectable instances: `adb devices` + probe standard MuMu 12 ports (+ `adb connect`).
 * @returns {Promise<Array<{serial:string,status:string,label:string,port:number|null,source:string}>>}
 */
async function listMumuInstances(options = {}) {
  const adb = options.adbPath || 'adb';
  const execFileFn = options.execFileFn || childProcess.execFile;
  const probe = options.probePort || ((p) => probeTcpPort(p, '127.0.0.1', options.probeTimeoutMs || 300));
  const ports = options.ports || MUMU_PORTS;
  const devices = async () => {
    try { return parseAdbDevices((await execFileP(execFileFn, adb, ['devices'])).stdout); } catch { return []; }
  };
  let listed = await devices();
  const known = new Set(listed.map((d) => d.serial));
  const opened = [];
  for (const port of ports) {
    const serial = `127.0.0.1:${port}`;
    if (known.has(serial)) continue;
    // eslint-disable-next-line no-await-in-loop
    if (await probe(port)) opened.push(serial);
  }
  if (opened.length && options.connect !== false) {
    for (const serial of opened) {
      try { await execFileP(execFileFn, adb, ['connect', serial]); } catch { /* ignore */ }
    }
    listed = await devices();
  }
  const bySerial = new Map();
  for (const d of listed) bySerial.set(d.serial, { ...d, source: 'adb-devices' });
  for (const serial of opened) {
    if (!bySerial.has(serial)) bySerial.set(serial, { serial, status: 'port-open', source: 'port-probe' });
  }
  return [...bySerial.values()].map((d) => ({ ...d, port: portFromSerial(d.serial), label: labelForSerial(d.serial) }))
    .sort((a, b) => (a.port || 0) - (b.port || 0));
}

// ---------------------------------------------------------------------------
// Pause command
// ---------------------------------------------------------------------------

function buildPauseCommand(opts = {}) {
  const mode = opts.mode || 'keyevent';
  if (mode === 'keyevent') return `input keyevent ${Number.isInteger(opts.keycode) ? opts.keycode : KEYCODE_ESCAPE}`;
  if (mode === 'tap') {
    let { x, y } = opts;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      const res = opts.resolution || { width: 1920, height: 1080 };
      const ratio = opts.tapRatio || DEFAULT_PAUSE_TAP_RATIO;
      x = res.width * ratio.x;
      y = res.height * ratio.y;
    }
    return `input tap ${Math.round(x)} ${Math.round(y)}`;
  }
  if (mode === 'raw' && opts.command) return String(opts.command);
  throw new Error(`unsupported pause mode: ${mode}`);
}

/** Parse `wm size` output → { width, height } (landscape-normalised). */
function parseWmSize(text) {
  const all = [...String(text || '').matchAll(/(\d{3,5})x(\d{3,5})/g)];
  if (!all.length) return null;
  const m = all[all.length - 1]; // "Override size" wins when present
  const a = Number(m[1]); const b = Number(m[2]);
  return { width: Math.max(a, b), height: Math.min(a, b) };
}

// ---------------------------------------------------------------------------
// Persistent ADB shell session
// ---------------------------------------------------------------------------

class PersistentAdbSession extends EventEmitter {
  constructor(options = {}) {
    super();
    if (!options.serial) throw new Error('PersistentAdbSession requires a serial');
    this.adbPath = options.adbPath || 'adb';
    this.serial = options.serial;
    this.spawnFn = options.spawnFn || childProcess.spawn;
    this.autoRestart = options.autoRestart !== false;
    this.restartDelayMs = Number.isFinite(options.restartDelayMs) ? options.restartDelayMs : 150;
    this.maxRestarts = Number.isFinite(options.maxRestarts) ? options.maxRestarts : 20;
    this.pauseCommand = options.pauseCommand || buildPauseCommand(options.pause);
    this.child = null;
    this.spawnCount = 0;
    this.restarts = 0;
    this.sentCount = 0;
    this.closing = false;
    this._restartTimer = null;
  }

  get isAlive() {
    return !!(this.child && this.child.exitCode == null && !this.child.killed && this.child.stdin && !this.child.stdin.destroyed);
  }

  start() {
    if (this.isAlive) return this.child;
    this.closing = false;
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    const child = this.spawnFn(this.adbPath, ['-s', this.serial, 'shell'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.spawnCount += 1;
    this.child = child;
    if (child.stdin && child.stdin.on) child.stdin.on('error', (err) => this.emit('session-error', err));
    if (child.stdout && child.stdout.on) child.stdout.on('data', (d) => this.emit('output', String(d)));
    if (child.stderr && child.stderr.on) child.stderr.on('data', (d) => this.emit('stderr', String(d)));
    child.once('error', (err) => { this.emit('session-error', err); this._onExit(child, null, 'error'); });
    child.once('exit', (code, signal) => this._onExit(child, code, signal));
    this.emit('spawn', { serial: this.serial, spawnCount: this.spawnCount });
    return child;
  }

  _onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this.emit('exit', { code, signal, serial: this.serial });
    if (this.closing || !this.autoRestart) return;
    if (this.restarts >= this.maxRestarts) { this.emit('give-up', { restarts: this.restarts }); return; }
    this.restarts += 1;
    const restart = () => { this._restartTimer = null; if (!this.closing) { this.start(); this.emit('restart', { restarts: this.restarts, spawnCount: this.spawnCount }); } };
    if (this.restartDelayMs <= 0) restart();
    else this._restartTimer = setTimeout(restart, this.restartDelayMs);
  }

  /** Write one shell command line to the persistent session. */
  send(command) {
    if (this.closing) throw new Error('session closed');
    if (!this.isAlive) this.start();
    const line = String(command).replace(/[\r\n]+/g, ' ').trim();
    const at = Date.now();
    this.child.stdin.write(`${line}\n`);
    this.sentCount += 1;
    this.emit('sent', { command: line, at });
    return { ok: true, command: line, at, spawnCount: this.spawnCount };
  }

  pause(meta) {
    const r = this.send(this.pauseCommand);
    this.emit('pause', { ...r, meta });
    return r;
  }

  setPauseCommand(cmdOrOpts) {
    this.pauseCommand = typeof cmdOrOpts === 'string' ? cmdOrOpts : buildPauseCommand(cmdOrOpts);
  }

  close(timeoutMs = 1500) {
    this.closing = true;
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(); }, timeoutMs);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      try { child.stdin.write('exit\n'); child.stdin.end(); } catch { try { child.kill(); } catch { /* ignore */ } }
    });
  }
}

// ---------------------------------------------------------------------------
// Auto-pause scheduler
// ---------------------------------------------------------------------------

function normalizePauseNodes(nodes) {
  return (nodes || [])
    .filter((n) => n && Number.isFinite(Number(n.frame)) && n.autoPause !== false && n.enabled !== false)
    .map((n, i) => ({ ...n, id: n.id != null ? String(n.id) : `pause-${i}-${n.frame}`, frame: Math.round(Number(n.frame)) }))
    .sort((a, b) => a.frame - b.frame);
}

/** Flag consecutive auto-pause nodes closer than `minGap` frames. */
function detectAdjacentPauses(nodes, minGap = MIN_PAUSE_INTERVAL_FRAMES) {
  const sorted = normalizePauseNodes(nodes);
  const warnings = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const gap = sorted[i].frame - sorted[i - 1].frame;
    if (gap < minGap) {
      warnings.push({ code: ADJACENT_PAUSE_WARNING, nodeA: sorted[i - 1].id, nodeB: sorted[i].id, frameA: sorted[i - 1].frame, frameB: sorted[i].frame, gap, advice: ADJACENT_PAUSE_ADVICE });
    }
  }
  return warnings;
}

class AutoPauseScheduler extends EventEmitter {
  /**
   * @param {object} o
   * @param {Array} o.nodes auto-pause track nodes `{ id?, frame, label?, autoPause? }`
   * @param {number} [o.pauseLeadFrames=1]
   * @param {number} [o.minIntervalFrames=5] debounce lock
   * @param {(node, frame) => any} [o.trigger] or `o.session` (PersistentAdbSession-like with pause())
   */
  constructor(o = {}) {
    super();
    this.pauseLeadFrames = Number.isFinite(o.pauseLeadFrames) ? o.pauseLeadFrames : DEFAULT_PAUSE_LEAD_FRAMES;
    this.minIntervalFrames = Number.isFinite(o.minIntervalFrames) ? o.minIntervalFrames : MIN_PAUSE_INTERVAL_FRAMES;
    this.lateToleranceFrames = Number.isFinite(o.lateToleranceFrames) ? o.lateToleranceFrames : DEFAULT_LATE_TOLERANCE_FRAMES;
    this.session = o.session || null;
    this.trigger = o.trigger || (this.session ? (node, frame) => this.session.pause({ nodeId: node.id, frame }) : null);
    this.armed = o.armed !== false;
    this.lastFrame = null;
    this.lastTriggerFrame = null;
    this.setNodes(o.nodes || []);
  }

  setNodes(nodes) {
    this.nodes = normalizePauseNodes(nodes).map((n) => ({ ...n, status: 'pending', warning: undefined }));
    this.warnings = detectAdjacentPauses(this.nodes, this.minIntervalFrames);
    for (const w of this.warnings) {
      for (const n of this.nodes) if (n.id === w.nodeA || n.id === w.nodeB) n.warning = ADJACENT_PAUSE_WARNING;
    }
    return this.warnings;
  }

  arm(on = true) { this.armed = !!on; this.emit('armed', this.armed); }

  reset(toFrame = null) {
    for (const n of this.nodes) n.status = 'pending';
    this.lastTriggerFrame = null;
    this.lastFrame = toFrame;
    this.emit('reset', { frame: toFrame });
  }

  /** Feed the live frame (`F_now`). Returns the events emitted during this tick. */
  tick(frame) {
    const f = Math.round(Number(frame));
    if (!Number.isFinite(f)) return [];
    const events = [];
    if (this.lastFrame != null && f < this.lastFrame) {
      // timeline rewound (retry / manual reset) → re-arm nodes after the new frame
      for (const n of this.nodes) if (n.frame - this.pauseLeadFrames > f) n.status = 'pending';
      if (this.lastTriggerFrame != null && this.lastTriggerFrame > f) this.lastTriggerFrame = null;
    }
    const first = this.lastFrame == null;
    const prev = this.lastFrame;
    this.lastFrame = f;
    for (const n of this.nodes) {
      if (n.status !== 'pending') continue;
      const fireAt = n.frame - this.pauseLeadFrames;
      if (f < fireAt) break; // sorted
      // Joined mid-battle / large forward jump: don't fire a stale burst of past nodes.
      const lateBy = f - fireAt;
      if ((first || (prev != null && f - prev > this.lateToleranceFrames)) && lateBy > this.lateToleranceFrames) {
        n.status = 'missed';
        const ev = { type: 'missed', node: n, frame: f, lateBy };
        events.push(ev); this.emit('missed', ev);
        continue;
      }
      if (!this.armed) {
        n.status = 'skipped';
        const ev = { type: 'skipped', node: n, frame: f, reason: 'disarmed' };
        events.push(ev); this.emit('skipped', ev);
        continue;
      }
      if (this.lastTriggerFrame != null && f - this.lastTriggerFrame < this.minIntervalFrames) {
        n.status = 'debounced';
        const ev = { type: 'debounced', node: n, frame: f, sinceLast: f - this.lastTriggerFrame, warning: ADJACENT_PAUSE_WARNING, advice: ADJACENT_PAUSE_ADVICE };
        events.push(ev); this.emit('debounced', ev);
        continue;
      }
      n.status = 'fired';
      this.lastTriggerFrame = f;
      const ev = { type: 'trigger', node: n, frame: f, targetFrame: n.frame, leadFrames: n.frame - f };
      try {
        ev.result = this.trigger ? this.trigger(n, f) : null;
      } catch (err) {
        ev.error = err; this.emit('trigger-error', ev);
      }
      events.push(ev); this.emit('trigger', ev);
    }
    return events;
  }

  getUpcoming(frame, count = 5) {
    const f = Number.isFinite(frame) ? frame : (this.lastFrame || 0);
    return this.nodes.filter((n) => n.frame >= f).slice(0, count).map((n) => ({ ...n, countdown: n.frame - f }));
  }

  snapshot() {
    return { armed: this.armed, pauseLeadFrames: this.pauseLeadFrames, minIntervalFrames: this.minIntervalFrames, lastFrame: this.lastFrame, lastTriggerFrame: this.lastTriggerFrame, nodes: this.nodes.map((n) => ({ ...n })), warnings: this.warnings.slice() };
  }
}

// ---------------------------------------------------------------------------
// High-level controller (detect → choose instance → persistent session → scheduler)
// ---------------------------------------------------------------------------

class MumuAutoPauseController extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.adbPath = options.adbPath || null;
    this.instances = [];
    this.session = null;
    this.serial = null;
    this.scheduler = new AutoPauseScheduler({
      nodes: options.nodes || [],
      pauseLeadFrames: options.pauseLeadFrames,
      minIntervalFrames: options.minIntervalFrames,
      armed: options.armed,
      trigger: (node, frame) => (this.session ? this.session.pause({ nodeId: node.id, frame }) : { ok: false, reason: 'no-session' }),
    });
    for (const ev of ['trigger', 'debounced', 'missed', 'skipped', 'trigger-error']) this.scheduler.on(ev, (e) => this.emit(ev, e));
  }

  async detect() {
    const r = await detectMumuAdb({ ...this.options, adbPath: this.options.adbPath });
    this.adbPath = r.adbPath || r.fallback || null;
    this.emit('adb', r);
    return r;
  }

  async refreshInstances() {
    if (!this.adbPath) await this.detect();
    this.instances = await listMumuInstances({ ...this.options, adbPath: this.adbPath || 'adb' });
    this.emit('instances', this.instances);
    return this.instances;
  }

  async selectInstance(serial) {
    if (this.session) await this.session.close();
    this.serial = serial;
    this.session = new PersistentAdbSession({ ...this.options, adbPath: this.adbPath || 'adb', serial });
    this.session.on('restart', (e) => this.emit('session-restart', e));
    this.session.on('session-error', (e) => this.emit('session-error', e));
    this.session.start();
    this.emit('selected', { serial });
    return this.session;
  }

  setNodes(nodes) { return this.scheduler.setNodes(nodes); }
  arm(on) { this.scheduler.arm(on); }
  onFrame(frame) { return this.scheduler.tick(frame); }
  testPause() { return this.session ? this.session.pause({ test: true }) : { ok: false, reason: 'no-session' }; }

  status() {
    return { adbPath: this.adbPath, serial: this.serial, connected: !!(this.session && this.session.isAlive), instances: this.instances, scheduler: this.scheduler.snapshot() };
  }

  async close() { if (this.session) await this.session.close(); this.session = null; }
}

module.exports = {
  FPS,
  MIN_PAUSE_INTERVAL_FRAMES,
  DEFAULT_PAUSE_LEAD_FRAMES,
  KEYCODE_ESCAPE,
  MUMU_PORTS,
  ADJACENT_PAUSE_WARNING,
  ADJACENT_PAUSE_ADVICE,
  DEFAULT_PAUSE_TAP_RATIO,
  candidateAdbPaths,
  expandAdbCandidates,
  parseRegistryOutput,
  queryRegistryInstallPaths,
  detectMumuAdb,
  parseAdbDevices,
  portFromSerial,
  mumuInstanceIndexFromPort,
  labelForSerial,
  probeTcpPort,
  listMumuInstances,
  buildPauseCommand,
  parseWmSize,
  PersistentAdbSession,
  normalizePauseNodes,
  detectAdjacentPauses,
  AutoPauseScheduler,
  MumuAutoPauseController,
};
