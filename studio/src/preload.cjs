'use strict';
/**
 * Secure Electron 35 preload bridge for Mujica CC Studio main workbench.
 *
 * Exposes ONLY the locked `window.mujicaStudio` API via contextBridge
 * (`contextIsolation: true`, `nodeIntegration: false`).
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, cb) {
  if (typeof cb !== 'function') return () => {};
  const listener = (_event, payload) => {
    try { cb(payload); } catch (_) { /* isolate renderer callback errors */ }
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const mujicaStudio = Object.freeze({
  // App & Meta
  getAppInfo: () => ipcRenderer.invoke('app:get-info'),
  openExternalUrl: (url) => ipcRenderer.invoke('app:open-external', url),
  getAvatarUrl: (charId) => (charId ? `mujica-asset://avatars/${encodeURIComponent(String(charId))}.webp` : ''),
  getSkillIconUrl: (skillId) => (skillId ? `mujica-asset://skills/${encodeURIComponent(String(skillId))}.webp` : ''),
  getEnemyIconUrl: (enemyId) => (enemyId ? `mujica-asset://enemies/${encodeURIComponent(String(enemyId))}.webp` : ''),

  // DB Queries & Presets
  searchEntities: (query, opts) => ipcRenderer.invoke('db:search-entities', query, opts),
  listOperators: (filter) => ipcRenderer.invoke('db:list-operators', filter),
  getOperatorBundle: (charId) => ipcRenderer.invoke('db:get-operator-bundle', charId),
  getEnemy: (enemyId) => ipcRenderer.invoke('db:get-enemy', enemyId),
  listStages: () => ipcRenderer.invoke('db:list-stages'),
  getStageBundle: (stageId) => ipcRenderer.invoke('db:get-stage-bundle', stageId),
  listCrisisSeasons: () => ipcRenderer.invoke('db:list-crisis-seasons'),
  getRangeGrid: (rangeId) => ipcRenderer.invoke('db:get-range-grid', rangeId),
  listPresets: () => ipcRenderer.invoke('presets:list'),
  savePresetOverride: (preset) => ipcRenderer.invoke('presets:save-override', preset),
  listPrimitiveCatalog: () => ipcRenderer.invoke('primitives:list-catalog'),
  getOperatorPrimitives: (charId) => ipcRenderer.invoke('primitives:get', charId),
  saveOperatorPrimitivesOverride: (payload) => ipcRenderer.invoke('primitives:save-override', payload),
  listProposals: () => ipcRenderer.invoke('proposals:list'),
  adoptProposal: (proposalId) => ipcRenderer.invoke('proposals:adopt', proposalId),

  // Simulation, Downgrade Prober, 50-Account Roster Matcher, AI Sandbox
  resolveOperatorStats: (charId, build) => ipcRenderer.invoke('sim:resolve-operator-stats', charId, build),
  simulatePlaybook: (playbook, opts) => ipcRenderer.invoke('sim:simulate-playbook', playbook, opts),
  probeDowngrades: (playbook, opts) => ipcRenderer.invoke('roster:probe-downgrades', playbook, opts),
  matchGuildRoster: (playbook, accountIdsOrNull, opts) => ipcRenderer.invoke('roster:match-guild', playbook, accountIdsOrNull, opts),
  sandboxCall: (methodName, args) => ipcRenderer.invoke('sandbox:call', methodName, args),

  // Playbooks, Accounts, .akpack, Universal 3-Channel Import/Export
  listPlaybooks: () => ipcRenderer.invoke('playbooks:list'),
  loadPlaybook: (id) => ipcRenderer.invoke('playbooks:load', id),
  savePlaybook: (playbook) => ipcRenderer.invoke('playbooks:save', playbook),

  listAccounts: () => ipcRenderer.invoke('accounts:list'),
  importAccountsFromText: (rawText, sourceName) => ipcRenderer.invoke('accounts:import-text', rawText, sourceName),
  importAccountsDialog: () => ipcRenderer.invoke('accounts:import-dialog'),
  deleteAccount: (accountId) => ipcRenderer.invoke('accounts:delete', accountId),
  generateDemoAccounts: (count) => ipcRenderer.invoke('accounts:generate-demo', count),

  importUniversalPayload: (payload) => ipcRenderer.invoke('io:import-universal', payload),
  getPathForFile: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') return webUtils.getPathForFile(file) || null;
    } catch (_) { /* ignore */ }
    return (file && typeof file.path === 'string' && file.path) || null;
  },
  openImportDialog: () => ipcRenderer.invoke('io:open-import-dialog'),
  exportAkpackDialog: (payload) => ipcRenderer.invoke('io:export-akpack-dialog', payload),
  exportTimelineDialog: (payload) => ipcRenderer.invoke('io:export-timeline-dialog', payload),

  // Runtime & MuMu 12 HUD
  getRuntimeStatus: () => ipcRenderer.invoke('runtime:get-status'),
  quickConnectMumu: (opts) => ipcRenderer.invoke('runtime:quick-connect-mumu', opts),
  disconnectMumu: () => ipcRenderer.invoke('runtime:disconnect-mumu'),
  startCostRuler: () => ipcRenderer.invoke('runtime:start-cost-ruler'),
  stopCostRuler: () => ipcRenderer.invoke('runtime:stop-cost-ruler'),
  toggleDemoTicker: (enabled, opts) => ipcRenderer.invoke('runtime:toggle-demo-ticker', enabled, opts),
  detectMumuInstances: (customAdbPath) => ipcRenderer.invoke('runtime:detect-mumu', customAdbPath),
  selectMumuInstance: (serial) => ipcRenderer.invoke('runtime:select-mumu', serial),
  testMumuPause: () => ipcRenderer.invoke('runtime:test-mumu-pause'),
  setAutoPauseArmed: (armed, leadFrames) => ipcRenderer.invoke('runtime:set-auto-pause-armed', armed, leadFrames),
  launchTimelineToolFallback: (opts) => ipcRenderer.invoke('runtime:launch-timeline-tool', opts),

  openHud: (opts) => ipcRenderer.invoke('hud:open', opts),
  closeHud: () => ipcRenderer.invoke('hud:close'),
  pushHudTimeline: (opts) => ipcRenderer.invoke('hud:push-timeline', opts),

  // Push events (return unsubscribe fn)
  onRuntimeTick: (cb) => subscribe('runtime:tick', cb),
  onRuntimeStatus: (cb) => subscribe('runtime:status', cb),
  onHudWriteBack: (cb) => subscribe('hud:write-back', cb),
});

contextBridge.exposeInMainWorld('mujicaStudio', mujicaStudio);
