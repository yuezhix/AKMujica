'use strict';
/**
 * Mujica CC Studio - headless simulation & tactical engine (src/sim).
 * Zero DOM / zero Electron. Safe for node --test, Electron 35 main, MCP bridges.
 */

const constants = require('./constants');
const statSolver = require('./stat_solver');
const runeEngine = require('./rune_engine');
const primitiveCatalog = require('./primitive_catalog');
const primitives = require('./primitives');
const forwardSim = require('./forward_sim');
const presets = require('./presets');
const counterRecommender = require('./counter_recommender');
const stabilityScorer = require('./stability_scorer');
const sandboxBridge = require('./sandbox_bridge');

module.exports = {
  constants,
  statSolver,
  runeEngine,
  primitiveCatalog,
  primitives,
  forwardSim,
  presets,
  counterRecommender,
  stabilityScorer,
  sandboxBridge,
  // flat convenience exports
  FPS: constants.FPS,
  roundHalfToEven: constants.roundHalfToEven,
  calcAttackIntervalFrames: constants.calcAttackIntervalFrames,
  scaleWindupFrames: constants.scaleWindupFrames,
  parseTimeInput: constants.parseTimeInput,
  formatInputFrames: constants.formatInputFrames,
  formatCompact: constants.formatCompact,
  formatClock: constants.formatClock,
  formatSpoken: constants.formatSpoken,
  resolveOperatorStats: statSolver.resolveOperatorStats,
  filterContractModules: statSolver.filterContractModules,
  applyRunesToStage: runeEngine.applyRunesToStage,
  applyRunesToOperator: runeEngine.applyRunesToOperator,
  applyRunesToEnemy: runeEngine.applyRunesToEnemy,
  computeRedeployCost: runeEngine.computeRedeployCost,
  simulatePlaybook: forwardSim.simulatePlaybook,
  computeRouteEtaFrames: forwardSim.computeRouteEtaFrames,
  createTacticalSandboxBridge: sandboxBridge.createTacticalSandboxBridge,
  queryCounterOperatorsFull: counterRecommender.queryCounterOperatorsFull,
  evaluatePlaybookStability: stabilityScorer.evaluatePlaybookStability,
  rankCandidateProposals: stabilityScorer.rankCandidateProposals,
  listPresets: presets.listPresets,
  getPreset: presets.getPreset,
  resolvePresetStats: presets.resolvePresetStats
};
