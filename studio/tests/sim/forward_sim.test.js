'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { simulatePlaybook, computeRouteEtaFrames } = require('../../src/sim/forward_sim');
const fx = require('./fixtures');

describe('forward_sim', () => {
  it('applies moveMultiplier=0.5 (60 frames/tile at moveSpeed 1.0) and handles WAIT_CURRENT_FRAGMENT_TIME & DISAPPEAR', () => {
    const route = { startPosition: [0, 0], checkpoints: [{ type: 'MOVE', position: [3, 0] }] };
    assert.equal(computeRouteEtaFrames(route, 1.0), 180); // 3 tiles * 60 f/tile
    assert.equal(computeRouteEtaFrames(route, 1.0, 0.5), 180);
    assert.equal(computeRouteEtaFrames(route, 1.0, 1.0), 90);

    // WAIT_CURRENT_FRAGMENT_TIME absorbs slow/delay up to absolute barrier
    const barrierRoute = {
      startPosition: [0, 0],
      checkpoints: [
        { type: 'MOVE', position: [2, 0] }, // 120f
        { type: 'WAIT_CURRENT_FRAGMENT_TIME', time: 10 }, // wait until fragmentStart + 300f -> absorbs 180f
        { type: 'DISAPPEAR' },
        { type: 'WAIT_FOR_SECONDS', time: 2 }, // untargetable for 60f
        { type: 'APPEAR_AT_POS', position: [6, 0] },
        { type: 'MOVE', position: [8, 0] } // 120f
      ]
    };
    const r = simulatePlaybook({
      stage: { options: { initialCost: 20, maxCost: 99, moveMultiplier: 0.5 } },
      operators: [fx.customOp('sniper', { tile: [2, 0], rangeTiles: 1, attackMode: 'NORMAL', stats: { atk: 100, baseAttackTime: 0.5 } })],
      enemies: [fx.enemy('e1', { spawnFrame: 0, attributes: { maxHp: 1e6, moveSpeed: 1.0 }, route: barrierRoute })],
      actions: [{ id: 'd1', unitId: 'sniper', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 310 } }], // deploys while disappeared!
      objectives: { allowLeaks: true }
    });
    assert.equal(r.enemySummary[0].absorbedFrames, 180);
    assert.equal(r.enemySummary[0].leakFrame, 300 + 60 + 120); // 480f exact!
    assert.equal(r.unitSummary[0].hits, 0); // enemy was disappeared at [2,0], reappeared at [6,0] out of range!
  });

  it('fixes legacy core.js bug #1: f = 0 deploy properly deducts DP and rejects insufficient initial DP', () => {
    const ok = simulatePlaybook({
      stage: { options: { initialCost: 15, maxCost: 99, costIncreaseTime: 1 } },
      operators: [fx.customOp('op1', { stats: { cost: 11 } })],
      enemies: [],
      actions: [{ id: 'd0', unitId: 'op1', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } }]
    });
    assert.equal(ok.passed, true);
    assert.equal(ok.dpCurve[0].frame, 0);
    assert.equal(ok.dpCurve[0].dp, 4); // 15 - 11 = 4 (legacy loop skipped f=0!)

    const fail = simulatePlaybook({
      stage: { options: { initialCost: 10, maxCost: 99, costIncreaseTime: 1 } },
      operators: [fx.customOp('op1', { stats: { cost: 11 } })],
      enemies: [],
      actions: [{ id: 'd0', unitId: 'op1', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } }]
    });
    assert.equal(fail.passed, false);
    assert.equal(fail.violations[0].type, 'DP_SHORTFALL');
    assert.equal(fail.violations[0].frame, 0);
  });

  it('fixes legacy core.js bug #2: 2nd/3rd redeploy 1.5x/2.0x DP escalation & standard vs charger retreat refund', () => {
    const r = simulatePlaybook({
      stage: { options: { initialCost: 50, maxCost: 99, costIncreaseTime: 1 } },
      operators: [
        fx.customOp('std', { stats: { cost: 11, respawnTime: 5 }, tile: [0, 0] }),
        { unitId: 'bpipe', presetId: 'char_222_bpipe', build: { potential: 1 }, tile: [1, 0] } // cost 13, charger full refund
      ],
      enemies: [],
      actions: [
        { id: 'd1', unitId: 'std', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } }, // -11
        { id: 'r1', unitId: 'std', action: 'retreat', intent: { kind: 'FIXED_FRAME', frame: 10 } }, // +floor(11/2) = +5
        { id: 'd2', unitId: 'std', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 160 } }, // -floor(11*1.5) = -16
        { id: 'r2', unitId: 'std', action: 'retreat', intent: { kind: 'FIXED_FRAME', frame: 170 } }, // +floor(16/2) = +8
        { id: 'd3', unitId: 'std', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 320 } }, // -(11*2) = -22
        { id: 'bp1', unitId: 'bpipe', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 20 } }, // -13
        { id: 'bpr', unitId: 'bpipe', action: 'retreat', intent: { kind: 'FIXED_FRAME', frame: 25 } } // +13 (charger full refund!)
      ]
    });
    assert.equal(r.passed, true);
    const stdDeploys = r.deployOrder.filter((d) => d.unitId === 'std').map((d) => d.cost);
    assert.deepEqual(stdDeploys, [11, 16, 22]);
    const retreats = r.compiledTimeline.filter((e) => e.action === 'retreat');
    assert.equal(retreats.find((e) => e.actionId === 'r1').refund, 5);
    assert.equal(retreats.find((e) => e.actionId === 'r2').refund, 8);
    assert.equal(retreats.find((e) => e.actionId === 'bpr').refund, 13);
  });

  it('fixes legacy core.js bug #3: duration<=0 permanent, power-strike, multi-charge (liberator ramp kept), manual cancel', () => {
    const r = simulatePlaybook({
      stage: { options: { initialCost: 80, maxCost: 99 } },
      operators: [
        { unitId: 'phatm2_s2', presetId: 'char_1042_phatm2', skillIndex: 2, tile: [2, 1] }, // permanent
        { unitId: 'leizi2', presetId: 'char_1043_leizi2', skillIndex: 1, tile: [3, 0] }, // 3-charge instant, liberator
        { unitId: 'titi', presetId: 'char_4056_titi', skillIndex: 2, tile: [3, 2] }, // manual cancel friendly sleep
        fx.customOp('guard', { tile: [3, 1], stats: { position: 'MELEE', blockCnt: 3, cost: 10 }, attackMode: 'NORMAL' })
      ],
      enemies: [fx.enemy('e1', { spawnFrame: 0, attributes: { maxHp: 5e5, moveSpeed: 1.0 }, route: fx.lane(1, 0, 10) })],
      actions: [
        { id: 'd1', unitId: 'phatm2_s2', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'd2', unitId: 'leizi2', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'd3', unitId: 'titi', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'd4', unitId: 'guard', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 's_l1', unitId: 'leizi2', action: 'skill', intent: { kind: 'READY_ON_CHARGE_K', k: 3, fireCount: 2 } },
        { id: 's_titi', unitId: 'titi', action: 'skill', intent: { kind: 'FIXED_FRAME', frame: 200 } }, // guard already blocking e1!
        { id: 'c_titi', unitId: 'titi', action: 'cancel_skill', intent: { kind: 'FIXED_FRAME', frame: 230 } }
      ],
      objectives: { allowLeaks: true },
      maxFrames: 1000
    });
    // Tragodia S2 auto-activates permanently at sp=25s -> f=750
    const permAct = r.compiledTimeline.find((e) => e.unitId === 'phatm2_s2' && e.action === 'auto_skill');
    assert.ok(permAct && permAct.frame >= 750 && permAct.frame <= 752);
    assert.equal(r.compiledTimeline.some((e) => e.unitId === 'phatm2_s2' && e.action === 'skill_end'), false);
    // Leizi2 fired 2 of 3 charges at f=480
    assert.equal(r.unitSummary.find((u) => u.unitId === 'leizi2').activations, 2);
    // Titi S2 released guard's block on e1 at f=200 (warning) and cancelled cleanly at f=230
    assert.equal(r.violations.some((v) => v.type === 'FRIENDLY_SLEEP_BLOCK_RELEASE' && v.unitId === 'guard'), true);
    assert.equal(r.compiledTimeline.some((e) => e.unitId === 'titi' && e.action === 'skill_end' && e.detail === 'manual_cancel' && e.frame === 230), true);
  });

  it('emits immuneConflicts error on teleport-immune enemies (Shu S3 & Yu S2) and respects forbidden tiles', () => {
    const r = simulatePlaybook({
      stage: { options: { initialCost: 60, maxCost: 99 }, runes: [{ key: 'global_forbid_location', blackboard: [{ key: 'x', value: 9 }, { key: 'y', value: 9 }] }] },
      operators: [
        { unitId: 'yu', presetId: 'char_2026_yu', skillIndex: 2, tile: [3, 1] },
        fx.customOp('bad', { tile: [9, 9] })
      ],
      enemies: [fx.enemy('witch', { enemyId: 'enemy_1599_dctwch', level: 'BOSS', immunities: { teleportImmune: true }, attributes: { maxHp: 5e5, moveSpeed: 1.0 }, route: fx.lane(1, 0, 10) })],
      actions: [
        { id: 'd_yu', unitId: 'yu', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'd_bad', unitId: 'bad', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 5 } },
        { id: 's_yu', unitId: 'yu', action: 'skill', intent: { kind: 'INTERCEPT_AT_TILE', enemyId: 'witch', tile: [2, 1] } }
      ],
      objectives: { allowLeaks: true },
      maxFrames: 700
    });
    assert.equal(r.passed, false);
    assert.equal(r.immuneConflicts.length, 1);
    assert.equal(r.immuneConflicts[0].immunity, 'teleport');
    assert.equal(r.immuneConflicts[0].enemyId, 'witch');
    assert.equal(r.violations.some((v) => v.type === 'FORBIDDEN_TILE' && v.unitId === 'bad'), true);
  });

  it('compiles CHAIN_AFTER_SPAN, RETREAT_AFTER_SKILL, RETREAT_AFTER_N_HITS and honors roster overridesByCharId/costDeltaByCharId', () => {
    const r = simulatePlaybook({
      stage: { options: { initialCost: 40, maxCost: 99 } },
      operators: [
        fx.customOp('cc1', { tile: [2, 0], skill: { spInit: 10, spCost: 10, durationSec: 2, effects: [{ primitive: 'CONTROL_SPAN', status: 'stun', durationSec: 2, on: 'activate' }] } }),
        fx.customOp('cc2', { tile: [2, 0], skill: { spInit: 10, spCost: 10, durationSec: 2, effects: [{ primitive: 'CONTROL_SPAN', status: 'stun', durationSec: 2, on: 'activate' }] } }),
        fx.customOp('hit3', { tile: [2, 0], attackMode: 'NORMAL', stats: { baseAttackTime: 0.5, atk: 100 } })
      ],
      enemies: [fx.enemy('e1', { spawnFrame: 0, attributes: { maxHp: 1e6, moveSpeed: 1.0 }, route: fx.lane(0, 1, 8) })],
      actions: [
        { id: 'd1', unitId: 'cc1', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'd2', unitId: 'cc2', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'd3', unitId: 'hit3', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 's1', unitId: 'cc1', action: 'skill', intent: { kind: 'FIXED_FRAME', frame: 30 } },
        { id: 's2', unitId: 'cc2', action: 'skill', intent: { kind: 'CHAIN_AFTER_SPAN', afterActionId: 's1', span: 'control', offsetFrames: 0 } },
        { id: 'ret1', unitId: 'cc1', action: 'retreat', intent: { kind: 'RETREAT_AFTER_SKILL', afterActionId: 's1' } },
        { id: 'ret3', unitId: 'hit3', action: 'retreat', intent: { kind: 'RETREAT_AFTER_N_HITS', n: 3 } }
      ],
      objectives: { allowLeaks: true, controlWindows: [{ enemyId: 'e1', startFrame: 30, endFrame: 149 }] },
      maxFrames: 600
    });
    assert.equal(r.passed, true);
    assert.equal(r.controlGaps.length, 0);
    assert.equal(r.compiledTimeline.find((e) => e.actionId === 's2').frame, 90); // 30 + 60f exact seamless handoff
    assert.equal(r.compiledTimeline.find((e) => e.actionId === 'ret1').frame, 90);
    assert.equal(r.unitSummary.find((u) => u.unitId === 'hit3').hits, 3);

    // roster-pack overridesByCharId + costDeltaByCharId on squad[]
    const rSquad = simulatePlaybook({
      stage: { options: { initialCost: 20, maxCost: 99 } },
      squad: [{ charId: 'char_151_myrtle', profession: 'PIONEER', skillIndex: 1, tile: [0, 0] }],
      enemies: [],
      actions: [{ id: 'd', unitId: 'char_151_myrtle', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } }]
    }, {
      overridesByCharId: { char_151_myrtle: { potential: 1 } }, // pot1 base cost = 10 (vs pot6 = 8)
      costDeltaByCharId: { char_151_myrtle: 3 } // +3 extra -> 13
    });
    assert.equal(rSquad.passed, true);
    assert.equal(rSquad.deployOrder[0].cost, 13);
  });

  it('runs Benchmark Playbook A (perma-control/teleport axis: Shu S3 + Yu S2 + Titi S2 + Leizi2 S1)', () => {
    const r = simulatePlaybook(fx.benchmarkPermaControl());
    assert.equal(r.passed, true);
    assert.equal(r.controlGaps.length, 0);
    assert.equal(r.immuneConflicts.length, 0);
    assert.ok(r.enemySummary.find((e) => e.id === 'elite_a').teleports >= 1); // Shu S3 sow return fired
    assert.ok(r.enemySummary.find((e) => e.id === 'elite_b').teleports >= 1); // Yu S2 pull fired
    assert.equal(r.unitSummary.find((u) => u.unitId === 'leizi2').activations, 3);
    assert.equal(r.compiledTimeline.some((e) => e.unitId === 'titi' && e.action === 'skill_end' && e.detail === 'manual_cancel'), true);
    assert.equal(r.metrics.vanguardDpSurplus, 6); // Myrtle +14 - 8
  });

  it('runs Benchmark Playbook B (burst/elemental/Boss-phase axis: Tragodia + Logos + Wisdel + Yu vs 2-phase BOSS)', () => {
    const r = simulatePlaybook(fx.benchmarkBurstBoss());
    assert.equal(r.passed, true);
    const escort = r.enemySummary.find((e) => e.id === 'escort');
    const boss = r.enemySummary.find((e) => e.id === 'boss');
    assert.equal(escort.alive, false);
    assert.equal(boss.alive, false);
    assert.equal(boss.phaseIndex, 1);
    assert.ok(boss.overflowDiscarded > 0);
    assert.ok(boss.damageBlockedByInvuln > 0);
    // Strict element threshold assertions: ELITE = 1000, BOSS = 2000
    assert.ok(escort.burstLog.length >= 1 && escort.burstLog.every((b) => b.threshold === 1000));
    assert.ok(boss.burstLog.length >= 2 && boss.burstLog.every((b) => b.threshold === 2000));
    assert.ok(r.metrics.killMargins[0].marginFrames > 0);
  });

  it('simulates a realistic 3-minute (5400-frame) playbook in < 2.0 ms averaged over 50 runs', () => {
    const pb = fx.benchmarkPermaControl();
    // Warm up V8 JIT so TurboFan finishes compiling the hot loop before measurement
    for (let i = 0; i < 30; i++) simulatePlaybook(pb, { maxFrames: 5400, runFullHorizon: true });
    let totalMs = 0;
    const runs = 50;
    for (let i = 0; i < runs; i++) {
      const res = simulatePlaybook(pb, { maxFrames: 5400, runFullHorizon: true });
      assert.equal(res.passed, true);
      totalMs += res.elapsedMs;
    }
    const avgMs = totalMs / runs;
    assert.ok(avgMs < 2.0, `expected < 2.0 ms average over 50 runs, got ${avgMs.toFixed(3)} ms`);
  });
});
