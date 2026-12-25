'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { importAccounts } = require(path.join(__dirname, '../../src/roster/account_adapters'));
const { probeDowngrades } = require(path.join(__dirname, '../../src/roster/downgrade_prober'));
const { matchGuildRoster, TIERS, TIER_LABELS } = require(path.join(__dirname, '../../src/roster/roster_matcher'));
const roster = require(path.join(__dirname, '../../src/roster'));
const F = require('./fixtures');

const PB = F.BENCH_PLAYBOOK;

/** 50 raw Skland/MAA payloads with the tier each one must land in. */
function buildGuild() {
  const items = [];
  const add = (payload, tier, tag) => items.push({ payload, tier, tag });
  // every account gets a unique (non-binding) X1 level so no two accounts share a sim cache key
  const uniq = (ov = {}) => Object.assign({ char_x1: { level: 40 + items.length } }, ov);
  const S = (name, ov) => F.benchSkland(name, uniq(ov));
  const M = (name, ov) => F.benchMaa(name, uniq(ov));
  // ---- DIRECT_READY x15 ----
  for (let i = 0; i < 10; i++) add(S(`满配${i}`), TIERS.DIRECT_READY, 'full');
  for (let i = 0; i < 3; i++) add(S(`缺X3_${i}`, { char_x3: null }), TIERS.DIRECT_READY, 'friend-missing');
  for (let i = 0; i < 2; i++) add(S(`主C专一_${i}`, { char_d1_main: { skills: [10, 10, 7] } }), TIERS.DIRECT_READY, 'friend-d1');
  // ---- NEEDS_VERIFY_MASTERY_MOD x12 ----
  for (let i = 0; i < 10; i++) add(M(`MAA满潜${i}`), TIERS.NEEDS_VERIFY_MASTERY_MOD, 'maa');
  for (let i = 0; i < 2; i++) add(M(`MAA工具5潜${i}`, { char_t1_tool: { pot: 5 }, char_d1_main: { pot: 3 } }), TIERS.NEEDS_VERIFY_MASTERY_MOD, 'maa-floor');
  // ---- TRAINABLE x12 ----
  for (let i = 0; i < 6; i++) add(S(`双专精缺口${i}`, { char_d1_main: { skills: [10, 10, 8] }, char_s1: { skills: [10, 7, 7] } }), TIERS.TRAINABLE, 'two-spec-gaps');
  for (let i = 0; i < 4; i++) add(S(`缺X3模组0_${i}`, { char_x3: null, char_d1_main: { modules: { uniequip_001_d1: 1 } } }), TIERS.TRAINABLE, 'missing+module');
  for (let i = 0; i < 2; i++) add(M(`MAA精一主C${i}`, { char_x3: null, char_d1_main: { elite: 1, level: 70 } }), TIERS.TRAINABLE, 'maa-elite');
  // ---- HARD_POT_BLOCKED x11 ----
  for (let i = 0; i < 4; i++) add(S(`缺工具主C${i}`, { char_t1_tool: null, char_d1_main: null }), TIERS.HARD_POT_BLOCKED, 'missing2');
  for (let i = 0; i < 3; i++) add(S(`低潜${i}`, { char_t1_tool: { pot: 2 }, char_d1_main: { pot: 1, modules: { uniequip_002_d1: 3 } } }), TIERS.HARD_POT_BLOCKED, 'lowpot2');
  for (let i = 0; i < 4; i++) add(S(`双先锋1潜缺X3_${i}`, { char_v1: { pot: 1 }, char_v2: { pot: 1 }, char_x3: null }), TIERS.HARD_POT_BLOCKED, 'coupled-vanguard');
  return items;
}

test('50-account roster match: < 150ms and accurate 4-tier partition', () => {
  const items = buildGuild();
  assert.equal(items.length, 50);
  const { accounts, errors } = importAccounts(items.map((x) => x.payload));
  assert.equal(errors.length, 0);
  assert.equal(accounts.length, 50);

  const sim = F.createMockSim(F.BENCH_SCENARIO);
  const probe = probeDowngrades(PB, { simulatePlaybook: sim }); // cached per playbook in the app
  // warm-up (JIT) then measured run
  matchGuildRoster(PB, accounts, { simulatePlaybook: sim, probe });
  const t0 = process.hrtime.bigint();
  const out = matchGuildRoster(PB, accounts, { simulatePlaybook: sim, probe });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  // full cold path including the Layer-1 probe
  const cold = matchGuildRoster(PB, accounts, { simulatePlaybook: sim });

  console.log(`[roster-bench] 50 accounts matched in ${ms.toFixed(2)}ms (sims=${out.stats.simsRun}, pruned=${out.stats.pruned}); cold incl. L1 probe ${cold.stats.elapsedMs.toFixed(2)}ms; tiers=${JSON.stringify(out.stats.tierCounts)}`);
  assert.ok(ms < 150, `match took ${ms}ms`);
  assert.ok(cold.stats.elapsedMs < 150, `cold match took ${cold.stats.elapsedMs}ms`);

  const mismatches = [];
  out.results.forEach((r, i) => { if (r.tier !== items[i].tier) mismatches.push({ i, tag: items[i].tag, want: items[i].tier, got: r.tier, r }); });
  assert.deepEqual(mismatches.map((m) => `${m.i}:${m.tag}:${m.want}->${m.got}`), []);
  assert.deepEqual(out.stats.tierCounts, { DIRECT_READY: 15, NEEDS_VERIFY_MASTERY_MOD: 12, TRAINABLE: 12, HARD_POT_BLOCKED: 11 });
  assert.deepEqual(cold.stats.tierCounts, out.stats.tierCounts);
  for (const r of out.results) assert.equal(r.label, TIER_LABELS[r.tier]);
  assert.equal(TIER_LABELS.NEEDS_VERIFY_MASTERY_MOD, '❔ 潜能达标·待核实专精/模组');

  const byTag = (tag) => out.results.filter((r, i) => items[i].tag === tag);
  // friend support assignment
  for (const r of byTag('full')) assert.equal(r.friendSupport, null);
  for (const r of byTag('friend-missing')) assert.equal(r.friendSupport, 'char_x3');
  for (const r of byTag('friend-d1')) assert.equal(r.friendSupport, 'char_d1_main');
  // MAA: simulated at assumed M3/Mod3 but flagged for verification
  for (const r of byTag('maa')) {
    assert.ok(r.needsVerifyFields.some((v) => v.charId === 'char_d1_main' && v.field === 'moduleLevel' && v.assumed === 3));
    assert.ok(r.needsVerifyFields.some((v) => v.field === 'skillLevel' && v.assumed === 10));
  }
  // TRAINABLE exact upgrade checklists
  for (const r of byTag('two-spec-gaps')) {
    assert.equal(r.friendSupport, 'char_d1_main');
    assert.deepEqual(r.upgrades, [{ charId: 'char_s1', field: 'skillLevel', from: 7, to: 9 }]);
  }
  for (const r of byTag('missing+module')) {
    assert.equal(r.friendSupport, 'char_x3');
    assert.deepEqual(r.upgrades, [{ charId: 'char_d1_main', field: 'moduleLevel', from: 0, to: 2 }]);
  }
  for (const r of byTag('maa-elite')) {
    assert.equal(r.friendSupport, 'char_x3');
    assert.deepEqual(r.upgrades, [{ charId: 'char_d1_main', field: 'elite', from: 1, to: 2 }, { charId: 'char_d1_main', field: 'level', from: 70, to: 90 }]);
    assert.ok(r.needsVerifyFields.length > 0);
  }
  // HARD_POT_BLOCKED reasons
  for (const r of byTag('missing2')) {
    assert.equal(r.reason, 'MISSING_GE_2_HARD_POT');
    assert.equal(r.simsRun, 0, 'pruned without simulation');
    assert.deepEqual(r.blockers.map((b) => b.charId).sort(), ['char_d1_main', 'char_t1_tool']);
  }
  for (const r of byTag('lowpot2')) {
    assert.equal(r.reason, 'MISSING_GE_2_HARD_POT');
    assert.deepEqual(r.blockers.map((b) => [b.charId, b.reason, b.have, b.need]).sort(), [['char_d1_main', 'POTENTIAL_BELOW_FLOOR', 1, 3], ['char_t1_tool', 'POTENTIAL_BELOW_FLOOR', 2, 5]]);
  }
});

test('coupled dual-vanguard collapse is caught by the REAL full-squad sim (no static false-green)', () => {
  const sim = F.createMockSim(F.BENCH_SCENARIO);
  const { accounts } = importAccounts([
    F.benchSkland('双先锋1潜缺X3', { char_v1: { pot: 1 }, char_v2: { pot: 1 }, char_x3: null }),
    F.benchSkland('双先锋1潜全员', { char_v1: { pot: 1 }, char_v2: { pot: 1 } }),
    F.benchSkland('单先锋1潜缺X3', { char_v1: { pot: 1 }, char_x3: null })
  ]);
  const out = matchGuildRoster(PB, accounts, { simulatePlaybook: sim });
  const [coupled, borrow, single] = out.results;
  // every individual hard floor is satisfied (vanguard floors are pot 1) ...
  assert.equal(out.probe.layer1.hardFloors.char_v1.potential, 1);
  assert.equal(out.probe.layer1.hardFloors.char_v2.potential, 1);
  // ... yet the full squad sim fails: friend slot is forced onto the missing X3
  assert.equal(coupled.tier, TIERS.HARD_POT_BLOCKED);
  assert.equal(coupled.reason, 'SIM_FAILED_WITH_SUPPORT');
  assert.deepEqual(coupled.blockers.filter((b) => b.reason === 'POTENTIAL_INSUFFICIENT_IN_SQUAD').map((b) => b.charId).sort(), ['char_v1', 'char_v2']);
  assert.equal(coupled.sim.passed, false);
  assert.ok(coupled.sim.violations.some((v) => v.code === 'DP_DEADLINE_MISSED'));
  // with a free friend slot, borrowing a max vanguard fixes it — the no-friend attempt failed first
  assert.equal(borrow.tier, TIERS.DIRECT_READY);
  assert.equal(borrow.friendSupport, 'char_v1');
  assert.equal(borrow.attempts[0].friend, null);
  assert.equal(borrow.attempts[0].passed, false);
  // a single low vanguard is fine
  assert.equal(single.tier, TIERS.DIRECT_READY);
  // and the prober's pooled budget raised the same alarm
  assert.equal(out.probe.layer1.vanguardPool.coupledCollapse, true);
});

test('matcher accepts raw payloads directly and exposes roster index exports', () => {
  const sim = F.createMockSim(F.BENCH_SCENARIO);
  const out = roster.matchGuildRoster(PB, [F.benchSkland('raw'), F.benchMaa('rawmaa')], { simulatePlaybook: sim });
  assert.deepEqual(out.results.map((r) => r.tier), [TIERS.DIRECT_READY, TIERS.NEEDS_VERIFY_MASTERY_MOD]);
  assert.equal(typeof roster.probeDowngrades, 'function');
  assert.equal(typeof roster.importAccounts, 'function');
  assert.equal(typeof roster.detectDeployOrderInversion, 'function');
});

test('deploy-order inversion makes the matcher reject an otherwise passing account', () => {
  const sim = F.createMockSim(F.INVERSION_SCENARIO);
  const mk = (pot) => F.sklandAccount(`inv${pot}`, [F.sklandChar('char_a_sniper', { pot }), F.sklandChar('char_b_tank', {})], `9${pot}`);
  const { accounts } = importAccounts([mk(3), mk(2)]);
  const out = matchGuildRoster(F.INVERSION_PLAYBOOK, accounts, { simulatePlaybook: sim, friendSupport: false });
  assert.equal(out.results[0].tier, TIERS.DIRECT_READY);
  assert.equal(out.results[1].tier, TIERS.HARD_POT_BLOCKED, 'pot 2 passes the sim but flips aggro => not green');
});
