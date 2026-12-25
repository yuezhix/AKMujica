'use strict';
/**
 * Electron 35 native transparent always-on-top Dual-Mode HUD for MuMu 12 (v3).
 *
 *   const { createHudWindow } = require('./hud/hud_window.cjs');
 *   const hud = createHudWindow({ parentWindow: mainWin, initialMode: 'spotlight', onHudEvent: (evt) => {...} });
 *   hud.sendState({ reminderNodes, pauseNodes, mapMini, ... });  hud.sendTick({ frame, cost });
 *
 * Dual modes:
 *   - 'spotlight' (DEFAULT): compact 520x186 corner Focus Spotlight card (hero portrait + real skill icon +
 *     animated countdown ring + live mini-map tile locator + 3 upcoming chips).
 *   - 'strip': 1080x268 horizontal dual-track tuning ribbon + 1-click windup recorder + frame nudge.
 *
 * Runs with normal (asInvoker) rights in the same process as the main window, so Windows UIPI
 * never blocks drag-and-drop. Click-through uses setIgnoreMouseEvents(locked, { forward: true }).
 *
 * Standalone preview / screenshot:
 *   electron studio/src/hud/hud_window.cjs --capture-hud=out.png [--capture-hud-mode=spotlight|strip]
 */
const fs = require('node:fs');
const path = require('node:path');

const CHANNELS = Object.freeze({
  event: 'mujica-hud:event', // renderer → main (invoke)
  setMode: 'mujica-hud:set-mode', // renderer → main (invoke): 'spotlight' | 'strip'
  state: 'mujica-hud:state', // main → renderer: full state
  tick: 'mujica-hud:tick', // main → renderer: { frame, cost, fps, state }
  pauseFired: 'mujica-hud:pause-fired', // main → renderer: { nodeId, frame }
  instances: 'mujica-hud:instances', // main → renderer: [{ serial, label, status }]
  recorder: 'mujica-hud:recorder', // main → renderer: recorder snapshot
  fromHud: 'mujica-hud:from-hud', // main → parent window: forwarded HUD events
});

const OPACITY_MIN = 0.35;
const OPACITY_MAX = 1.0;

// Legacy default retained for callers that omit `initialMode` (keeps runtime unit tests 100% compatible).
const DEFAULT_SIZE = Object.freeze({ width: 1100, height: 214 });

const MODE_PRESETS = Object.freeze({
  spotlight: Object.freeze({ width: 520, height: 186, minWidth: 440, minHeight: 164 }),
  strip: Object.freeze({ width: 1080, height: 268, minWidth: 740, minHeight: 210 }),
});

const EVENT_TYPES = new Set([
  'set-opacity', 'set-click-through', 'set-mode', 'hover-interactive', 'close', 'ready',
  'set-auto-pause-armed', 'set-magnet-follow', 'select-instance', 'refresh-instances',
  'test-pause', 'recorder-mark-trigger', 'recorder-mark-effect', 'recorder-commit',
  'recorder-reset', 'nudge-frame', 'shift-offset', 'write-back-nodes', 'request-state',
]);

function clampOpacity(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return OPACITY_MAX;
  return Math.min(OPACITY_MAX, Math.max(OPACITY_MIN, n));
}

function normalizeMode(mode, fallback = 'spotlight') {
  if (typeof mode === 'string') {
    const m = mode.trim().toLowerCase();
    if (m === 'spotlight' || m === 'strip') return m;
  }
  return fallback;
}

function parseCaptureArg(argv = process.argv) {
  for (const a of argv || []) {
    const m = String(a).match(/^--capture-hud(?:=(.*))?$/);
    if (m) return m[1] ? m[1].replace(/^"|"$/g, '') : path.resolve('hud-capture.png');
  }
  return null;
}

function parseCaptureModeArg(argv = process.argv) {
  for (const a of argv || []) {
    const m = String(a).match(/^--(?:capture-hud-mode|hud-mode|mode)=(.+)$/);
    if (m) {
      const normalized = normalizeMode(m[1].replace(/^"|"$/g, ''), null);
      if (normalized) return normalized;
    }
  }
  return null;
}

/** BrowserWindow options — exported for tests / reuse. */
function buildHudWindowOptions({ preloadPath, bounds, opacity, mode } = {}) {
  const b = bounds || {};
  const preset = mode ? MODE_PRESETS[normalizeMode(mode, 'spotlight')] : null;
  const fallbackSize = preset || DEFAULT_SIZE;
  const minWidth = preset ? preset.minWidth : MODE_PRESETS.spotlight.minWidth;
  const minHeight = preset ? preset.minHeight : MODE_PRESETS.spotlight.minHeight;
  return {
    width: b.width || fallbackSize.width,
    height: b.height || fallbackSize.height,
    ...(Number.isFinite(b.x) && Number.isFinite(b.y) ? { x: b.x, y: b.y } : {}),
    minWidth,
    minHeight,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: true,
    movable: true,
    hasShadow: false,
    skipTaskbar: false,
    focusable: true,
    fullscreenable: false,
    maximizable: false,
    backgroundColor: '#00000000',
    title: 'Mujica HUD',
    opacity: clampOpacity(opacity == null ? 0.92 : opacity),
    show: false,
    webPreferences: {
      preload: preloadPath || path.join(__dirname, 'hud_preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // keep 30/60 FPS animations smooth while the game has focus
      spellcheck: false,
    },
  };
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonSafe(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
  } catch { /* non-fatal */ }
}

/** Keep restored bounds on a visible display (monitor unplugged → re-center). */
function sanitizeBounds(saved, displays) {
  if (!saved || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return null;
  if (!displays || !displays.length) return saved;
  const visible = displays.some(({ workArea: w }) => saved.x + 80 > w.x && saved.x < w.x + w.width - 80 && saved.y + 20 > w.y && saved.y < w.y + w.height - 20);
  return visible ? saved : { width: saved.width, height: saved.height };
}

function getWorkAreaForBounds(screen, curBounds) {
  if (!screen) return null;
  if (curBounds && typeof screen.getDisplayMatching === 'function') {
    try {
      const disp = screen.getDisplayMatching({
        x: Math.round(curBounds.x || 0),
        y: Math.round(curBounds.y || 0),
        width: Math.max(1, Math.round(curBounds.width || 100)),
        height: Math.max(1, Math.round(curBounds.height || 100)),
      });
      if (disp && disp.workArea) return disp.workArea;
    } catch { /* fall through */ }
  }
  if (typeof screen.getPrimaryDisplay === 'function') {
    const prim = screen.getPrimaryDisplay();
    if (prim && prim.workArea) return prim.workArea;
  }
  return null;
}

function computeAnchoredBounds(curBounds, targetW, targetH, workArea) {
  const w = Math.round(targetW);
  const h = Math.round(targetH);
  if (!curBounds || !Number.isFinite(curBounds.x) || !Number.isFinite(curBounds.y)) {
    if (!workArea) return { x: 0, y: 0, width: w, height: h };
    return {
      x: Math.round(workArea.x + (workArea.width - w) / 2),
      y: Math.round(workArea.y + workArea.height - h - 24),
      width: w,
      height: h,
    };
  }
  let x = curBounds.x;
  let y = curBounds.y;
  if (workArea) {
    const centerCur = curBounds.x + (curBounds.width || w) / 2;
    const centerWa = workArea.x + workArea.width / 2;
    // Anchor top-right when parked on right half, top-left when parked on left half.
    if (centerCur > centerWa) {
      x = curBounds.x + (curBounds.width || w) - w;
    }
    const pad = 8;
    const minX = workArea.x + pad;
    const maxX = Math.max(minX, workArea.x + workArea.width - w - pad);
    const minY = workArea.y + pad;
    const maxY = Math.max(minY, workArea.y + workArea.height - h - pad);
    x = Math.min(maxX, Math.max(minX, x));
    y = Math.min(maxY, Math.max(minY, y));
  }
  return { x: Math.round(x), y: Math.round(y), width: w, height: h };
}

/**
 * @param {object} o
 * @param {Electron.BrowserWindow} [o.parentWindow] main planning window (receives HUD events)
 * @param {string} [o.preloadPath]
 * @param {'spotlight'|'strip'} [o.initialMode] explicit HUD mode preset ('spotlight' default in runtime/demo)
 * @param {(evt: {type: string, payload: any}) => any} [o.onHudEvent]
 * @param {string} [o.boundsFile] JSON file for bounds/opacity/mode persistence (portable userdata)
 * @param {object} [o.initialState] first state pushed after load
 * @param {object} [o.electron] injectable { BrowserWindow, ipcMain, screen, app } (tests)
 */
function createHudWindow(o = {}) {
  // eslint-disable-next-line global-require
  const electron = o.electron || require('electron');
  const { BrowserWindow, ipcMain, screen } = electron;
  const boundsFile = o.boundsFile || null;
  const saved = boundsFile ? readJsonSafe(boundsFile) : null;
  const displays = screen && screen.getAllDisplays ? screen.getAllDisplays() : [];
  const argv = o.argv || process.argv;

  const explicitMode = normalizeMode(
    o.initialMode || (o.initialState && o.initialState.mode) || parseCaptureModeArg(argv) || (o.demo ? 'spotlight' : null),
    null
  );
  const activeMode = explicitMode || normalizeMode(saved && saved.mode, 'spotlight');

  const boundsByMode = {};
  if (saved && saved.boundsByMode && typeof saved.boundsByMode === 'object') {
    for (const m of ['spotlight', 'strip']) {
      const sb = sanitizeBounds(saved.boundsByMode[m], displays);
      if (sb && Number.isFinite(sb.width) && Number.isFinite(sb.height)) boundsByMode[m] = sb;
    }
  }

  let bounds = null;
  if (explicitMode) {
    const preset = MODE_PRESETS[explicitMode];
    const savedModeBounds = boundsByMode[explicitMode];
    if (savedModeBounds && Number.isFinite(savedModeBounds.x)) {
      bounds = {
        x: savedModeBounds.x,
        y: savedModeBounds.y,
        width: Math.max(preset.minWidth, savedModeBounds.width),
        height: Math.max(preset.minHeight, savedModeBounds.height),
      };
    } else {
      const wa = screen && screen.getPrimaryDisplay ? screen.getPrimaryDisplay().workArea : null;
      if (wa) {
        if (explicitMode === 'spotlight') {
          // Clean top-right corner placement keeps MuMu 12 battlefield & bottom DP bar completely clear.
          bounds = {
            width: preset.width,
            height: preset.height,
            x: Math.round(wa.x + wa.width - preset.width - 24),
            y: Math.round(wa.y + 24),
          };
        } else {
          bounds = {
            width: preset.width,
            height: preset.height,
            x: Math.round(wa.x + (wa.width - preset.width) / 2),
            y: Math.round(wa.y + wa.height - preset.height - 24),
          };
        }
      } else {
        bounds = { width: preset.width, height: preset.height };
      }
    }
  } else {
    bounds = sanitizeBounds(saved && saved.bounds, displays);
    if (!bounds || !Number.isFinite(bounds.x)) {
      const wa = screen && screen.getPrimaryDisplay ? screen.getPrimaryDisplay().workArea : null;
      if (wa) {
        const width = (bounds && bounds.width) || DEFAULT_SIZE.width;
        const height = (bounds && bounds.height) || DEFAULT_SIZE.height;
        // bottom-center: stays clear of Arknights' cost bar (bottom-right) and top HUD
        bounds = { width, height, x: Math.round(wa.x + (wa.width - width) / 2), y: Math.round(wa.y + wa.height - height - 24) };
      }
    }
  }

  const prefs = {
    opacity: clampOpacity(saved && saved.opacity != null ? saved.opacity : 0.92),
    clickThrough: false,
    mode: activeMode,
  };

  const win = new BrowserWindow(buildHudWindowOptions({
    preloadPath: o.preloadPath,
    bounds,
    opacity: prefs.opacity,
    mode: explicitMode || undefined,
  }));
  win.setAlwaysOnTop(true, 'screen-saver');
  if (win.setVisibleOnAllWorkspaces) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  let lastState = o.initialState ? { ...o.initialState } : null;

  const persist = () => {
    if (!boundsFile || win.isDestroyed()) return;
    const cur = win.getBounds();
    if (cur && Number.isFinite(cur.width) && Number.isFinite(cur.height)) {
      boundsByMode[prefs.mode] = { ...cur };
    }
    writeJsonSafe(boundsFile, { bounds: cur, opacity: prefs.opacity, mode: prefs.mode, boundsByMode });
  };
  let persistTimer = null;
  const schedulePersist = () => { clearTimeout(persistTimer); persistTimer = setTimeout(persist, 400); };
  win.on('moved', schedulePersist);
  win.on('resized', schedulePersist);

  const send = (channel, data) => { if (!win.isDestroyed()) win.webContents.send(channel, data); };
  const forwardToParent = (evt) => {
    const p = o.parentWindow;
    if (p && !p.isDestroyed() && p.webContents) p.webContents.send(CHANNELS.fromHud, evt);
  };

  const setOpacity = (v) => { prefs.opacity = clampOpacity(v); win.setOpacity(prefs.opacity); schedulePersist(); return prefs.opacity; };
  const setClickThrough = (locked) => {
    prefs.clickThrough = !!locked;
    win.setIgnoreMouseEvents(prefs.clickThrough, { forward: true });
    return prefs.clickThrough;
  };

  const setMode = (nextMode, { notifyRenderer = false } = {}) => {
    const mode = normalizeMode(nextMode, null);
    if (!mode) return { ok: false, error: `invalid HUD mode: ${nextMode}` };
    const preset = MODE_PRESETS[mode];
    const cur = win.isDestroyed() ? null : win.getBounds();

    // Save departing mode's size only when it plausibly belongs to that mode
    if (cur && prefs.mode !== mode) {
      const prevPreset = MODE_PRESETS[prefs.mode];
      if (prevPreset && cur.width >= prevPreset.minWidth && cur.height >= prevPreset.minHeight) {
        const plausible = prefs.mode === 'spotlight' ? cur.width <= 760 : cur.width >= 720;
        if (plausible) boundsByMode[prefs.mode] = { ...cur };
      }
    }

    prefs.mode = mode;

    if (!win.isDestroyed()) {
      // Lower/adjust minimum size BEFORE resizing so shrinking from strip -> spotlight never clamps!
      if (typeof win.setMinimumSize === 'function') {
        win.setMinimumSize(preset.minWidth, preset.minHeight);
      }
      const savedForMode = boundsByMode[mode];
      const targetW = (savedForMode && savedForMode.width >= preset.minWidth && (mode === 'spotlight' ? savedForMode.width <= 700 : savedForMode.width >= 740))
        ? savedForMode.width
        : preset.width;
      const targetH = (savedForMode && savedForMode.height >= preset.minHeight && (mode === 'spotlight' ? savedForMode.height <= 260 : savedForMode.height >= 210))
        ? savedForMode.height
        : preset.height;
      const wa = getWorkAreaForBounds(screen, cur);
      const nextBounds = computeAnchoredBounds(cur, targetW, targetH, wa);
      if (typeof win.setBounds === 'function') {
        win.setBounds(nextBounds);
      } else if (typeof win.setSize === 'function') {
        win.setSize(nextBounds.width, nextBounds.height);
      }
    }

    schedulePersist();
    if (notifyRenderer) {
      send(CHANNELS.state, { ...(lastState || {}), mode: prefs.mode, opacity: prefs.opacity, clickThrough: prefs.clickThrough });
    }
    return { ok: true, mode: prefs.mode, bounds: win.isDestroyed() ? null : win.getBounds() };
  };

  const modeHandler = async (event, rawMode) => {
    if (event.sender !== win.webContents) return undefined;
    const modeVal = typeof rawMode === 'object' && rawMode !== null ? rawMode.mode : rawMode;
    return setMode(modeVal, { notifyRenderer: false });
  };

  const handler = async (event, msg) => {
    if (event.sender !== win.webContents) return undefined; // another window's IPC
    const type = msg && msg.type;
    const payload = msg ? msg.payload : undefined;
    if (!EVENT_TYPES.has(type)) return { ok: false, error: `unknown HUD event ${type}` };
    switch (type) {
      case 'set-opacity': return { ok: true, opacity: setOpacity(payload) };
      case 'set-click-through': return { ok: true, clickThrough: setClickThrough(payload) };
      case 'set-mode': return setMode(payload, { notifyRenderer: false });
      case 'hover-interactive':
        // While click-through is locked, hovering the control strip temporarily re-enables input.
        if (prefs.clickThrough) win.setIgnoreMouseEvents(!payload, { forward: true });
        return { ok: true };
      case 'close': persist(); win.close(); return { ok: true };
      case 'ready':
      case 'request-state':
        if (lastState) send(CHANNELS.state, { ...lastState, mode: prefs.mode, opacity: prefs.opacity, clickThrough: prefs.clickThrough });
        else send(CHANNELS.state, { mode: prefs.mode, opacity: prefs.opacity, clickThrough: prefs.clickThrough, bridged: true });
        return { ok: true };
      default: break;
    }
    const evt = { type, payload, at: Date.now() };
    forwardToParent(evt);
    let result;
    if (o.onHudEvent) {
      try { result = await o.onHudEvent(evt); } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
    }
    return { ok: true, result };
  };

  if (ipcMain.removeHandler) {
    ipcMain.removeHandler(CHANNELS.event);
    ipcMain.removeHandler(CHANNELS.setMode);
  }
  ipcMain.handle(CHANNELS.event, handler);
  ipcMain.handle(CHANNELS.setMode, modeHandler);

  win.once('ready-to-show', () => { if (o.show !== false) win.showInactive ? win.showInactive() : win.show(); });
  win.on('closed', () => {
    clearTimeout(persistTimer);
    if (ipcMain.removeHandler) {
      ipcMain.removeHandler(CHANNELS.event);
      ipcMain.removeHandler(CHANNELS.setMode);
    }
    if (o.onClosed) o.onClosed();
  });

  const capturePath = o.capturePath !== undefined ? o.capturePath : parseCaptureArg(argv);
  let captured = null;
  if (capturePath) {
    captured = new Promise((resolve) => {
      win.webContents.once('did-finish-load', () => {
        setTimeout(async () => {
          try {
            const img = await win.webContents.capturePage();
            fs.mkdirSync(path.dirname(path.resolve(capturePath)), { recursive: true });
            fs.writeFileSync(capturePath, img.toPNG());
            console.log(`[hud] captured ${capturePath}`);
            resolve(capturePath);
          } catch (err) { console.error('[hud] capture failed', err); resolve(null); }
        }, o.captureDelayMs || 1500);
      });
    });
  }

  const loadQuery = {};
  if (o.demo) loadQuery.demo = '1';
  if (explicitMode) loadQuery.mode = explicitMode;
  win.loadFile(path.join(__dirname, 'hud.html'), { query: loadQuery });

  return {
    window: win,
    channels: CHANNELS,
    captured,
    sendState(state) {
      const next = state || {};
      lastState = { ...(lastState || {}), ...next };
      if (next.mode && normalizeMode(next.mode, null)) {
        setMode(next.mode, { notifyRenderer: false });
      }
      send(CHANNELS.state, { ...lastState, mode: prefs.mode, opacity: prefs.opacity, clickThrough: prefs.clickThrough });
    },
    sendTick(tick) { send(CHANNELS.tick, tick); },
    sendPauseFired(info) { send(CHANNELS.pauseFired, info); },
    sendInstances(list) { send(CHANNELS.instances, list); },
    sendRecorder(snapshot) { send(CHANNELS.recorder, snapshot); },
    setOpacity,
    setClickThrough,
    setMode: (mode) => setMode(mode, { notifyRenderer: true }),
    getPrefs: () => ({ ...prefs }),
    close() { if (!win.isDestroyed()) win.close(); },
  };
}

module.exports = {
  createHudWindow,
  buildHudWindowOptions,
  clampOpacity,
  normalizeMode,
  parseCaptureArg,
  parseCaptureModeArg,
  sanitizeBounds,
  CHANNELS,
  OPACITY_MIN,
  OPACITY_MAX,
  DEFAULT_SIZE,
  MODE_PRESETS,
};

// Standalone preview: `electron studio/src/hud/hud_window.cjs [--capture-hud=path] [--capture-hud-mode=spotlight|strip]`
if (require.main === module) {
  // eslint-disable-next-line global-require
  const { app, protocol } = require('electron');
  if (protocol && protocol.registerSchemesAsPrivileged) {
    protocol.registerSchemesAsPrivileged([
      { scheme: 'mujica-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: false } },
    ]);
  }
  app.whenReady().then(() => {
    if (protocol && protocol.handle) {
      const resRoot = path.join(__dirname, '..', '..', 'resources');
      const hostMap = {
        avatars: path.join(resRoot, 'avatars'),
        skills: path.join(resRoot, 'skills'),
        enemies: path.join(resRoot, 'enemies'),
      };
      protocol.handle('mujica-asset', (req) => {
        try {
          const u = new URL(req.url);
          const dir = hostMap[u.hostname.toLowerCase()];
          const file = decodeURIComponent(u.pathname.replace(/^\/+/, ''));
          if (dir && /^[A-Za-z0-9_.\-\[\]]+$/.test(file) && !file.includes('..')) {
            const p = path.join(dir, file);
            if (fs.existsSync(p) && fs.statSync(p).isFile()) {
              return new Response(fs.readFileSync(p), {
                status: 200,
                headers: { 'Content-Type': 'image/webp', 'Cache-Control': 'public, max-age=86400' },
              });
            }
          }
        } catch { /* fall through */ }
        return new Response('Not Found', { status: 404 });
      });
    }
    const initialMode = parseCaptureModeArg(process.argv) || 'spotlight';
    const hud = createHudWindow({ demo: true, initialMode });
    if (hud.captured) hud.captured.then(() => app.quit());
  });
  app.on('window-all-closed', () => app.quit());
}
