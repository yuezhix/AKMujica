'use strict';
/**
 * HUD preload: the ONLY bridge between the sandboxed HUD renderer and the main process.
 * Exposes `window.mujicaHud` (contextIsolation + sandbox; no Node in the renderer).
 */
const { contextBridge, ipcRenderer } = require('electron');

const CH = {
  event: 'mujica-hud:event',
  setMode: 'mujica-hud:set-mode',
  state: 'mujica-hud:state',
  tick: 'mujica-hud:tick',
  pauseFired: 'mujica-hud:pause-fired',
  instances: 'mujica-hud:instances',
  recorder: 'mujica-hud:recorder',
};

const emit = (type, payload) => ipcRenderer.invoke(CH.event, { type, payload });

function subscribe(channel, cb) {
  if (typeof cb !== 'function') return () => {};
  const h = (_e, data) => cb(data);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
}

contextBridge.exposeInMainWorld('mujicaHud', {
  bridged: true,
  getAvatarUrl: (charId) => (charId ? `mujica-asset://avatars/${encodeURIComponent(String(charId))}.webp` : ''),
  getSkillIconUrl: (skillId) => (skillId ? `mujica-asset://skills/${encodeURIComponent(String(skillId))}.webp` : ''),
  getEnemyIconUrl: (enemyId) => (enemyId ? `mujica-asset://enemies/${encodeURIComponent(String(enemyId))}.webp` : ''),
  // main → HUD streams (each returns an unsubscribe function)
  onState: (cb) => subscribe(CH.state, cb),
  onTick: (cb) => subscribe(CH.tick, cb),
  onPauseFired: (cb) => subscribe(CH.pauseFired, cb),
  onInstances: (cb) => subscribe(CH.instances, cb),
  onRecorder: (cb) => subscribe(CH.recorder, cb),
  // lifecycle
  ready: () => emit('ready'),
  requestState: () => emit('request-state'),
  close: () => emit('close'),
  // window controls
  setMode: (mode) => ipcRenderer.invoke(CH.setMode, String(mode || 'spotlight')),
  setOpacity: (v) => emit('set-opacity', Number(v)),
  setClickThrough: (locked) => emit('set-click-through', !!locked),
  setInteractiveHover: (hovering) => emit('hover-interactive', !!hovering),
  // auto-pause / follow
  setAutoPauseArmed: (armed) => emit('set-auto-pause-armed', !!armed),
  setMagnetFollow: (on) => emit('set-magnet-follow', !!on),
  testPause: () => emit('test-pause'),
  // MuMu instance selection
  selectInstance: (serial) => emit('select-instance', String(serial || '')),
  refreshInstances: () => emit('refresh-instances'),
  // 1-click windup recorder
  recorder: {
    markTrigger: () => emit('recorder-mark-trigger'),
    markEffect: () => emit('recorder-mark-effect'),
    commit: () => emit('recorder-commit'),
    reset: () => emit('recorder-reset'),
  },
  // live node edits & runtime delay alignment → main window + MuMu auto-pause scheduler
  nudgeFrame: (nodeId, delta) => emit('nudge-frame', { nodeId: nodeId == null ? null : String(nodeId), delta: Number(delta) || 0 }),
  shiftOffset: (payload) => emit('shift-offset', JSON.parse(JSON.stringify(payload || {}))),
  writeBackNodes: (edits) => emit('write-back-nodes', JSON.parse(JSON.stringify(edits || []))),
});
