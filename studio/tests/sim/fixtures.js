'use strict';
/** Shared fixtures for studio/tests/sim (not a test file itself). */

function customOp(unitId, opts) {
  const o = opts || {};
  const stats = Object.assign({
    charId: 'char_' + unitId, nameZh: unitId, profession: 'SNIPER', subProfessionId: 'fastshot', rarity: 6, position: 'RANGED',
    maxHp: 2000, atk: 500, def: 100, magicResistance: 0, cost: 10, blockCnt: 1, baseAttackTime: 1.0, attackSpeed: 100, respawnTime: 70,
    factions: {}, trait: {}
  }, o.stats || {});
  const entry = Object.assign({ unitId, tile: [0, 0], rangeTiles: 3, damageType: 'PHYSICAL', attackMode: 'NONE', windupFrames: 0 }, o);
  entry.stats = stats;
  entry.skill = Object.assign({ name: unitId + '-skill', spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL', spInit: 0, spCost: 10, durationSec: 5, maxChargeTime: 1, effects: [], mods: {} }, o.skill || {});
  return entry;
}

function enemy(id, opts) {
  const o = opts || {};
  const out = Object.assign({ id, enemyId: 'enemy_' + id, level: 'NORMAL', spawnFrame: 0 }, o);
  out.attributes = Object.assign({ maxHp: 1e7, atk: 300, def: 0, magicResistance: 0, moveSpeed: 1.0, baseAttackTime: 2, attackSpeed: 100 }, o.attributes || {});
  out.immunities = Object.assign({}, o.immunities || {});
  out.route = o.route || { startPosition: [0, 0], checkpoints: [{ type: 'MOVE', position: [10, 0] }] };
  return out;
}

function lane(y, x0, x1) {
  return { startPosition: [x0, y], checkpoints: [{ type: 'MOVE', position: [x1, y] }] };
}

/**
 * Benchmark A: perma-control / teleport axis
 *   Shu S3 sow-return loop on lane A, Leizi2 S1 3-charge strikes (liberator ramp kept),
 *   Yu S2 intercept pull + block on lane B, Titi S2 friendly sleep with manual cancel.
 */
function benchmarkPermaControl() {
  const fodder = [];
  for (let i = 0; i < 3; i++) fodder.push(enemy('fodder_b' + (i + 1), { enemyId: 'enemy_1007_slime', level: 'NORMAL', spawnFrame: 600 + i * 60, attributes: { maxHp: 2500, def: 100, moveSpeed: 1.0 }, route: lane(4, 0, 12), waveId: 'wave_1' }));
  for (let i = 0; i < 8; i++) fodder.push(enemy('late_b' + (i + 1), { enemyId: 'enemy_1007_slime', level: 'NORMAL', spawnFrame: 2400 + i * 300, attributes: { maxHp: 2500, def: 100, moveSpeed: 1.0 }, route: lane(4, 0, 12), waveId: 'wave_3' }));
  return {
    id: 'bench_perma_teleport',
    name: '永控/传送解：黍S3 + 余S2 + 缇缇S2 + 司霆惊蛰S1',
    stage: {
      stageId: 'bench_perma_teleport',
      options: { initialCost: 40, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.5 },
      runes: [
        { key: 'enemy_attribute_mul', blackboard: [{ key: 'max_hp', value: 1.0 }, { key: 'atk', value: 1.2 }], professionMask: 1023, buildableMask: 'ALL' },
        { key: 'char_cost_add', blackboard: [{ key: 'cost', value: 0 }], professionMask: 1023, buildableMask: 'ALL' }
      ]
    },
    operators: [
      { unitId: 'myrtle', presetId: 'char_151_myrtle', tile: [1, 6] },
      { unitId: 'shu', presetId: 'char_2025_shu', tile: [4, 0] },
      { unitId: 'leizi2', presetId: 'char_1043_leizi2', skillIndex: 1, tile: [5, 0] },
      { unitId: 'yu', presetId: 'char_2026_yu', skillIndex: 2, tile: [7, 4] },
      { unitId: 'titi', presetId: 'char_4056_titi', skillIndex: 2, tile: [3, 2] }
    ],
    enemies: [
      enemy('elite_a', { enemyId: 'enemy_1508_faust', level: 'ELITE', spawnFrame: 300, attributes: { maxHp: 24000, def: 300, magicResistance: 20, moveSpeed: 1.0 }, route: lane(1, 0, 12), waveId: 'wave_1' }),
      enemy('elite_b', { enemyId: 'enemy_1509_mousek', level: 'ELITE', spawnFrame: 900, attributes: { maxHp: 40000, def: 300, magicResistance: 20, moveSpeed: 1.0 }, route: lane(4, 0, 12), waveId: 'wave_2' })
    ].concat(fodder),
    actions: [
      { id: 'D_myrtle', unitId: 'myrtle', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
      { id: 'D_shu', unitId: 'shu', action: 'deploy', intent: { kind: 'ASAP_ON_DP' } },
      { id: 'D_leizi2', unitId: 'leizi2', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'D_shu' } },
      { id: 'S_myrtle', unitId: 'myrtle', action: 'skill', intent: { kind: 'READY_ON_SP' } },
      { id: 'D_yu', unitId: 'yu', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'D_leizi2' } },
      { id: 'D_titi', unitId: 'titi', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'D_yu' } },
      { id: 'S_shu', unitId: 'shu', action: 'skill', intent: { kind: 'READY_ON_SP' }, params: { sowTiles: [[4, 1]] } },
      { id: 'S_leizi2', unitId: 'leizi2', action: 'skill', intent: { kind: 'READY_ON_CHARGE_K', k: 3, fireCount: 3, notBefore: 600 } },
      { id: 'S_yu', unitId: 'yu', action: 'skill', intent: { kind: 'INTERCEPT_AT_TILE', enemyId: 'elite_b', tile: [6, 4], leadFrames: 0 } },
      { id: 'S_titi', unitId: 'titi', action: 'skill', intent: { kind: 'READY_ON_SP', after: 'S_leizi2' }, params: { cancelAfterFrames: 60 } }
    ],
    objectives: {
      controlWindows: [{ enemyId: 'elite_b', startFrame: 1240, endFrame: 1800, countBlockAsControl: true, label: 'Yu S2 hold elite_b' }]
    }
  };
}

/**
 * Benchmark B: burst / elemental / boss-phase axis
 *   Tragodia S1 nervous power strikes, Logos S3 necrosis, Wiš'adel S3 2-shot strike,
 *   Yu S1 as blocker vs a 2-phase BOSS (2000 threshold) + ELITE escort.
 */
function benchmarkBurstBoss(killByFrame) {
  return {
    id: 'bench_burst_boss',
    name: '强杀/爆条解：酒神S1 + 逻各斯S3 + 维什戴尔S3 vs 双阶段 Boss',
    stage: { stageId: 'bench_burst_boss', options: { initialCost: 60, maxCost: 99, costIncreaseTime: 1 }, runes: [
      { key: 'enemy_attribute_mul', blackboard: [{ key: 'max_hp', value: 1.2 }, { key: 'enemy', valueStr: 'enemy_boss_x|enemy_escort' }], professionMask: 1023 }
    ] },
    operators: [
      { unitId: 'yu', presetId: 'char_2026_yu', skillIndex: 1, tile: [6, 1], incomingHitIntervalFrames: 25 },
      { unitId: 'tragodia', presetId: 'char_1042_phatm2', skillIndex: 1, tile: [5, 3] },
      { unitId: 'logos', presetId: 'char_4133_logos', skillIndex: 3, tile: [6, 3] },
      { unitId: 'wisdel', presetId: 'char_1035_wisdel', skillIndex: 3, tile: [4, 4] }
    ],
    enemies: [
      enemy('escort', { enemyId: 'enemy_escort', level: 'ELITE', spawnFrame: 60, attributes: { maxHp: 10000, def: 300, magicResistance: 20, moveSpeed: 1.0, epDamageResistance: 0 }, route: lane(1, 0, 10) }),
      enemy('boss', { enemyId: 'enemy_boss_x', level: 'BOSS', spawnFrame: 150, attributes: { maxHp: 25000, def: 400, magicResistance: 20, moveSpeed: 0.8, epResistance: 0, epDamageResistance: 0.2, baseAttackTime: 2.5 }, route: lane(1, 0, 10),
        phases: [{ maxHp: 25000, invulnFrames: 90 }, { maxHp: 30000, attributes: { def: 500, magicResistance: 30 } }] })
    ],
    actions: [
      { id: 'D_yu', unitId: 'yu', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
      { id: 'D_tragodia', unitId: 'tragodia', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'D_yu' } },
      { id: 'D_logos', unitId: 'logos', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'D_tragodia' } },
      { id: 'D_wisdel', unitId: 'wisdel', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'D_logos' } },
      { id: 'S_yu', unitId: 'yu', action: 'skill', intent: { kind: 'READY_ON_SP' } },
      { id: 'S_logos', unitId: 'logos', action: 'skill', intent: { kind: 'INTERCEPT_AT_TILE', enemyId: 'boss', tile: [5, 1], leadFrames: 0 } },
      { id: 'S_wisdel', unitId: 'wisdel', action: 'skill', intent: { kind: 'READY_ON_SP', notBefore: 900 } }
    ],
    objectives: { kills: [{ enemyId: 'boss', byFrame: killByFrame == null ? 3600 : killByFrame }] }
  };
}

module.exports = { customOp, enemy, lane, benchmarkPermaControl, benchmarkBurstBoss };
