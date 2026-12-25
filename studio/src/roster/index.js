'use strict';
/** Phase 3 roster layer: account normalization, dual-layer downgrade prober, guild roster matcher. */
const accountAdapters = require('./account_adapters');
const downgradeProber = require('./downgrade_prober');
const rosterMatcher = require('./roster_matcher');

module.exports = Object.assign({}, accountAdapters, downgradeProber, rosterMatcher, {
  accountAdapters,
  downgradeProber,
  rosterMatcher
});
