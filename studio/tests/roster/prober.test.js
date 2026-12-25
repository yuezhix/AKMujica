'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const P = require(path.join(__dirname, '../../src/roster/downgrade_prober'));
const F = require('./fixtures');

test('detectDeployOrderInversion flags A-before-B flipping to B-before-A', () => {
  const base = [{ charId: 'A', deployIndex: 0, frame: 120 }, { charId: 'B', deployIndex: 1, frame: 200 }, { charId: 'C', deployIndex: 2, frame: 400 }];
  const same = [{ charId: 'A', deployIndex: 0, frame: 150 }, { charId: 'B', deployIndex: 1, frame: 200 }, { charId: 'C', deployIndex: 2, frame: 420 }];
  const flipped = [{ charId: 'B', deployIndex: 0, frame: 200 }, { charId: 'A', deployIndex: 1, frame: 210 }, { charId: 'C', deployIndex: 2, frame: 400 }];
  assert.equal(P.detectDeployOrderInversion(base, same).inverted, false);
  const r = P.detectDeployOrderInversion(base, flipped);
  assert.equal(r.inverted, true);
  assert.deepEqual(r.inversions.map((x) => [x.before, x.after]), [['A', 'B']]);
  assert.deepEqual(r.inversions[0].candidateFrames, [210, 200]);
  // repeat deployments compared per occurrence
  const rb = [{ charId: 'A', frame: 10 }, { charId: 'B', frame: 20 }, { charId: 'A', frame: 900 }];
  const rc = [{ charId: 'A', frame: 10 }, { charId: 'A', frame: 15 }, { charId: 'B', frame: 20 }];
  assert.deepEqual(P.detectDeployOrderInversion(rb, rc).inversions.map((x) => [x.beforeKey, x.afterKey]), [['B#1', 'A#2']]);
});

test('Layer 1: deploy-order inversion aggro flip is caught, flagged red and NOT marked safe', () => {
  const sim = F.createMockSim(F.INVERSION_SCENARIO);
  const probe = P.probeDowngrades(F.INVERSION_PLAYBOOK, { simulatePlaybook: sim });
  assert.equal(probe.baseline.passed, true);
  const a = probe.layer1.perOperator.char_a_sniper;
  const pot2 = a.trials.potential.find((t) => t.value === 2);
  assert.equal(pot2.passed, true, 'the sim itself passes at pot 2 ...');
  assert.equal(pot2.aggroFlipped, true, '... but deploy order flipped');
  assert.equal(pot2.safe, false);
  assert.equal(a.floors.potential, 3, 'hard floor stops above the inverted candidate');
  assert.equal(a.aggroFlipped, true);
  const alert = probe.alerts.find((x) => x.code === 'DEPLOY_ORDER_INVERSION' && x.charId === 'char_a_sniper');
  assert.ok(alert);
  assert.equal(alert.level, 'red');
  assert.deepEqual(alert.inversions.map((x) => [x.before, x.after]), [['char_a_sniper', 'char_b_tank']]);
  // Layer 2 never accepts the inverted downgrade either
  assert.equal(probe.layer2.jointSafeBuilds.char_a_sniper.potential, 3);
  assert.equal(probe.layer2.jointVerified, true);
});

test('Layer 1 OAT hard floors on the benchmark squad', () => {
  const sim = F.createMockSim(F.BENCH_SCENARIO);
  const probe = P.probeDowngrades(F.BENCH_PLAYBOOK, { simulatePlaybook: sim });
  const hf = probe.layer1.hardFloors;
  assert.deepEqual(hf.char_d1_main, { potential: 3, moduleLevel: 2, skillLevel: 10, level: 90 });
  assert.equal(hf.char_t1_tool.potential, 5);
  assert.equal(hf.char_s1.skillLevel, 9);
  assert.deepEqual({ s: hf.char_d2.skillLevel, l: hf.char_d2.level, m: hf.char_d2.moduleLevel }, { s: 8, l: 60, m: 0 });
  assert.deepEqual(hf.char_x1, { potential: 1, moduleLevel: 0, skillLevel: 7, level: 1 });
  assert.equal(hf.char_v1.potential, 1);
  assert.equal(hf.char_v2.potential, 1);
  assert.deepEqual(probe.layer1.hardLockedPotentials.map((x) => [x.charId, x.minPotential]).sort(), [['char_d1_main', 3], ['char_t1_tool', 5]]);
});

test('Coupled dual-vanguard DP collapse: each alone OK at pot 1, together fail -> pooled budget catches it', () => {
  const sim = F.createMockSim(F.BENCH_SCENARIO);
  const probe = P.probeDowngrades(F.BENCH_PLAYBOOK, { simulatePlaybook: sim });
  const vp = probe.layer1.vanguardPool;
  assert.deepEqual(vp.vanguards, ['char_v1', 'char_v2']);
  assert.deepEqual(vp.individualFloors, { char_v1: 1, char_v2: 1 });
  assert.equal(vp.jointPotentialFloor, 2, 'both at pot 1 => +4 DP => main DPS misses deadline');
  assert.equal(vp.coupledCollapse, true);
  assert.equal(vp.method, 'costDelta-search');
  assert.equal(vp.pooledExtraDpBudget, 3);
  assert.equal(vp.costTrials[vp.costTrials.length - 1].safe, false);
  const alert = probe.alerts.find((x) => x.code === 'VANGUARD_POOLED_DP_COLLAPSE');
  assert.ok(alert);
  assert.equal(alert.level, 'red');
  // direct sim proof of the coupling
  const base = probe.baseline.builds;
  const one = P.cloneBuilds(base); one.char_v1.potential = 1;
  const both = P.cloneBuilds(one); both.char_v2.potential = 1;
  assert.equal(sim(F.BENCH_PLAYBOOK, { overridesByCharId: one }).passed, true);
  assert.equal(sim(F.BENCH_PLAYBOOK, { overridesByCharId: both }).passed, false);
});

test('Vanguard pooled budget falls back to metrics.vanguardDpSurplus when costDelta is not honored', () => {
  const sim = F.createMockSim(F.BENCH_SCENARIO, { honorCostDelta: false });
  const probe = P.probeDowngrades(F.BENCH_PLAYBOOK, { simulatePlaybook: sim, layers: [1] });
  assert.equal(probe.layer1.vanguardPool.method, 'metrics.vanguardDpSurplus');
  assert.equal(probe.layer1.vanguardPool.pooledExtraDpBudget, 3);
  assert.equal(probe.layer2, null);
});

test('Layer 2: sequential joint safe baseline in tool -> vanguard -> support -> sub_dps -> main_dps order', () => {
  const sim = F.createMockSim(F.BENCH_SCENARIO);
  const probe = P.probeDowngrades(F.BENCH_PLAYBOOK, { simulatePlaybook: sim });
  const l2 = probe.layer2;
  const roles = l2.order.map((o) => o.role);
  const prio = roles.map((r) => P.ROLE_PRIORITY[r]);
  assert.deepEqual(prio, prio.slice().sort((a, b) => a - b));
  assert.equal(l2.order[0].charId, 'char_t1_tool');
  assert.equal(l2.order[l2.order.length - 1].charId, 'char_d1_main');
  const js = l2.jointSafeBuilds;
  assert.equal(js.char_v1.potential, 1, 'first vanguard takes the floor');
  assert.equal(js.char_v2.potential, 2, 'second vanguard limited by pooled DP');
  assert.equal(js.char_d1_main.potential, 3);
  assert.equal(js.char_t1_tool.potential, 5);
  assert.equal(l2.jointVerified, true);
  assert.equal(sim(F.BENCH_PLAYBOOK, { overridesByCharId: js }).passed, true, 'joint builds genuinely simultaneously viable');
  assert.ok(l2.steps.some((s) => s.charId === 'char_v2' && s.to === 1 && !s.accepted));
  assert.ok(probe.stats.sims > 0 && probe.stats.cacheHits > 0);
});

test('baseline failure is reported instead of probing', () => {
  const sim = () => ({ passed: false, deployOrder: [], violations: [{ code: 'X' }], metrics: {} });
  const probe = P.probeDowngrades(F.BENCH_PLAYBOOK, { simulatePlaybook: sim });
  assert.equal(probe.baseline.passed, false);
  assert.equal(probe.alerts[0].code, 'BASELINE_FAILED');
  assert.equal(probe.layer1, null);
});

test('role inference and overrides', () => {
  const squad = P.getSquad({ squad: [{ charId: 'a', profession: 1 }, { charId: 'b', profession: 'SPECIAL' }, { charId: 'c', profession: 'CASTER', role: '主C' }, { charId: 'd', profession: 'MEDIC' }] }, { roleOverrides: { d: 'sub_dps' } });
  assert.deepEqual(squad.map((s) => [s.profession, s.role]), [['PIONEER', 'vanguard'], ['SPECIAL', 'tool'], ['CASTER', 'main_dps'], ['MEDIC', 'sub_dps']]);
  assert.equal(squad[0].baseline.potential, 6);
  assert.equal(squad[0].baseline.moduleLevel, 0, 'no module selected => module level 0');
});
