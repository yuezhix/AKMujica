'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHudWindow, buildHudWindowOptions, clampOpacity, parseCaptureArg, sanitizeBounds, CHANNELS } = require('../../src/hud/hud_window.cjs');

function fakeElectron() {
  const handlers = new Map();
  const wins = [];
  class FakeWebContents extends EventEmitter {
    constructor() { super(); this.sent = []; }
    send(ch, data) { this.sent.push([ch, data]); }
    async capturePage() { return { toPNG: () => Buffer.from([0x89, 0x50, 0x4e, 0x47]) }; }
  }
  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.webContents = new FakeWebContents();
      this.calls = [];
      this.destroyed = false;
      this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width, height: opts.height };
      wins.push(this);
    }
    setAlwaysOnTop(...a) { this.calls.push(['setAlwaysOnTop', ...a]); }
    setVisibleOnAllWorkspaces(...a) { this.calls.push(['setVisibleOnAllWorkspaces', ...a]); }
    setIgnoreMouseEvents(...a) { this.calls.push(['setIgnoreMouseEvents', ...a]); }
    setOpacity(v) { this.calls.push(['setOpacity', v]); }
    loadFile(f, o) { this.loaded = [f, o]; setImmediate(() => this.webContents.emit('did-finish-load')); }
    getBounds() { return this.bounds; }
    isDestroyed() { return this.destroyed; }
    show() {}
    showInactive() {}
    close() { this.destroyed = true; this.emit('closed'); }
  }
  const ipcMain = {
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: (ch) => handlers.delete(ch),
  };
  const screen = {
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
  };
  return { BrowserWindow, ipcMain, screen, handlers, wins };
}

test('HUD window: transparent, frameless, screen-saver always-on-top, sandboxed preload', () => {
  const o = buildHudWindowOptions({});
  assert.equal(o.transparent, true);
  assert.equal(o.frame, false);
  assert.equal(o.alwaysOnTop, true);
  assert.equal(o.resizable, true);
  assert.equal(o.hasShadow, false);
  assert.equal(o.backgroundColor, '#00000000');
  assert.equal(o.webPreferences.contextIsolation, true);
  assert.equal(o.webPreferences.nodeIntegration, false);
  assert.equal(o.webPreferences.sandbox, true);
  assert.ok(o.webPreferences.preload.endsWith('hud_preload.cjs'));
  assert.equal(clampOpacity(0.1), 0.35);
  assert.equal(clampOpacity(3), 1);
  assert.equal(clampOpacity('x'), 1);
  assert.equal(parseCaptureArg(['electron', '.', '--capture-hud=C:\\out\\#5 hud.png']), 'C:\\out\\#5 hud.png');
  assert.equal(parseCaptureArg(['electron']), null);
  assert.equal(sanitizeBounds({ x: 5000, y: 5000, width: 900, height: 200 }, [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }]).x, undefined);
});

test('createHudWindow wires click-through, opacity, IPC forwarding, bounds persistence and capture hook', async () => {
  const el = fakeElectron();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-hud-'));
  const boundsFile = path.join(dir, 'hud.json');
  const capturePath = path.join(dir, '#5-799-C', 'hud.png');
  const parent = { isDestroyed: () => false, webContents: { sent: [], send(ch, d) { this.sent.push([ch, d]); } } };
  const events = [];
  try {
    const hud = createHudWindow({ electron: el, parentWindow: parent, boundsFile, capturePath, captureDelayMs: 1, onHudEvent: (e) => { events.push(e); return { handled: e.type }; } });
    const win = el.wins[0];
    assert.deepEqual(win.calls[0], ['setAlwaysOnTop', true, 'screen-saver']);
    assert.equal(win.opts.y, 1040 - 214 - 24, 'default bottom-center placement');
    const handler = el.handlers.get(CHANNELS.event);
    const ev = { sender: win.webContents };
    assert.deepEqual(await handler(ev, { type: 'set-click-through', payload: true }), { ok: true, clickThrough: true });
    assert.deepEqual(win.calls.at(-1), ['setIgnoreMouseEvents', true, { forward: true }]);
    await handler(ev, { type: 'hover-interactive', payload: true });
    assert.deepEqual(win.calls.at(-1), ['setIgnoreMouseEvents', false, { forward: true }]);
    assert.deepEqual(await handler(ev, { type: 'set-opacity', payload: 0.05 }), { ok: true, opacity: 0.35 });
    const r = await handler(ev, { type: 'write-back-nodes', payload: [{ id: 'r4', frame: 2232, originalFrame: 2231 }] });
    assert.deepEqual(r.result, { handled: 'write-back-nodes' });
    assert.equal(events[0].payload[0].frame, 2232);
    const rs = await handler(ev, { type: 'shift-offset', payload: { delta: 8, fromFrame: 420, totalShift: 8 } });
    assert.deepEqual(rs.result, { handled: 'shift-offset' });
    assert.equal(events[1].payload.delta, 8);
    assert.equal(parent.webContents.sent[0][0], CHANNELS.fromHud);
    assert.equal((await handler(ev, { type: 'evil' })).ok, false);
    assert.equal(await handler({ sender: {} }, { type: 'close' }), undefined, 'foreign senders ignored');
    hud.sendState({ title: '#5-799-C', reminderNodes: [] });
    hud.sendTick({ frame: 2175, cost: 23 });
    assert.deepEqual(win.webContents.sent.at(-1), [CHANNELS.tick, { frame: 2175, cost: 23 }]);
    assert.equal(win.webContents.sent.at(-2)[1].title, '#5-799-C');
    assert.equal(await hud.captured, capturePath);
    assert.ok(fs.existsSync(capturePath));
    await handler(ev, { type: 'close' });
    assert.equal(el.handlers.has(CHANNELS.event), false, 'IPC handler removed on close');
    const saved = JSON.parse(fs.readFileSync(boundsFile, 'utf8'));
    assert.equal(saved.opacity, 0.35);
    assert.equal(saved.bounds.width, 1100);
    // reopen restores persisted opacity / bounds
    createHudWindow({ electron: el, boundsFile, capturePath: null });
    assert.equal(el.wins[1].opts.opacity, 0.35);
    assert.equal(el.wins[1].opts.x, saved.bounds.x);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('HUD static assets reference only local resources (CSP-safe)', () => {
  const hudDir = path.join(__dirname, '..', '..', 'src', 'hud');
  const html = fs.readFileSync(path.join(hudDir, 'hud.html'), 'utf8');
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /<script src="hud\.js"><\/script>/);
  assert.doesNotMatch(html, /(src|href)="https?:/);
  const js = fs.readFileSync(path.join(hudDir, 'hud.js'), 'utf8');
  for (const needle of ['建议配合划火柴/AFA过帧', 'AudioContext', 'setClickThrough', 'writeBackNodes', 'magnetFollow']) assert.ok(js.includes(needle) || html.includes(needle), needle);
  assert.ok(html.includes('标记起手') && html.includes('标记生效') && html.includes('回写主台') && html.includes('回写微调到主窗口'));
  const css = fs.readFileSync(path.join(hudDir, 'hud.css'), 'utf8');
  assert.match(css, /-webkit-app-region: drag/);
});
