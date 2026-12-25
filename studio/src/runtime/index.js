'use strict';
/** Phase 4 runtime: MuMu 12 ADB auto-pause, cost-ruler bridge, TimelineTool fallback. */
const mumuAdb = require('./mumu_adb');
const costRuler = require('./cost_ruler_bridge');
const timelineTool = require('./timeline_tool_launcher');

module.exports = {
  mumuAdb,
  costRuler,
  timelineTool,
  // flat re-exports of the main classes / helpers
  PersistentAdbSession: mumuAdb.PersistentAdbSession,
  AutoPauseScheduler: mumuAdb.AutoPauseScheduler,
  MumuAutoPauseController: mumuAdb.MumuAutoPauseController,
  detectMumuAdb: mumuAdb.detectMumuAdb,
  listMumuInstances: mumuAdb.listMumuInstances,
  detectAdjacentPauses: mumuAdb.detectAdjacentPauses,
  MIN_PAUSE_INTERVAL_FRAMES: mumuAdb.MIN_PAUSE_INTERVAL_FRAMES,
  CostRulerClient: costRuler.CostRulerClient,
  CostRulerSidecar: costRuler.CostRulerSidecar,
  WindupRecorder: costRuler.WindupRecorder,
  parseRulerPayload: costRuler.parseRulerPayload,
  formatBattleClock: costRuler.formatBattleClock,
  resolveCostRulerSidecar: costRuler.resolveCostRulerSidecar,
  prepareCostRulerConfig: costRuler.prepareCostRulerConfig,
  exportTimelineToolJson: timelineTool.exportTimelineToolJson,
  launchTimelineTool: timelineTool.launchTimelineTool,
  resolveTimelineTool: timelineTool.resolveTimelineTool,
  toNativeFsPath: timelineTool.toNativeFsPath,
};
