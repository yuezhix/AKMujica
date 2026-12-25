'use strict';
/** Mujica CC Studio portable data I/O layer — single entry point. */
const akpack = require('./akpack');
const stageImporter = require('./stage_importer');
const timelineInterop = require('./timeline_interop');
const userdataStore = require('./userdata_store');
const hotUpdate = require('./hot_update');

module.exports = Object.assign({}, akpack, stageImporter, timelineInterop, userdataStore, hotUpdate, {
  akpack,
  stageImporter,
  timelineInterop,
  userdataStore,
  hotUpdate,
});
