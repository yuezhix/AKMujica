'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sim = require('../../src/sim');
const { openClientDb } = require('../../src/db/client_db');
const io = require('../../src/io');

const studioRoot = path.resolve(__dirname, '../..');

describe('CC#5 涤墨作战 real-combat simulator rules & 57-enemy 920 playbook', () => {
  it('applies enemy_dmg_taken_mul, enemy_abnormal_immune, env_deploy_extra_cost & stage limits in rune_engine', () => {
    const runes = [
      { key: 'enemy_dmg_taken_mul', blackboard: [{ key: 'physical', value: 0.75 }] },
      { key: 'enemy_dmg_taken_mul', blackboard: [{ key: 'physical', value: 0.65 }] },
      { key: 'enemy_dmg_taken_mul', blackboard: [{ key: 'arts', value: 0.75 }, { key: 'arts', value: 0.65 }] },
      { key: 'enemy_abnormal_immune', blackboard: [{ key: 'enemy', valueStr: 'enemy_10166_tjgdlb' }, { key: 'stun', value: 1 }, { key: 'sleep', value: 1 }] },
      { key: 'env_deploy_extra_cost', blackboard: [{ key: 'value', value: 10 }] },
      { key: 'global_squad_num', blackboard: [{ key: 'value', value: 7 }] },
      { key: 'global_pchar_num', blackboard: [{ key: 'value', value: 5 }] },
      { key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'sp_mul', value: 0.5 }] },
      { key: 'level_hidden_group_enable', blackboard: [{ key: 'key', valueStr: 'fish' }] },
    ];
    const en = sim.applyRunesToEnemy({ enemyId: 'enemy_10166_tjgdlb', attributes: { maxHp: 10000, def: 100, magicResistance: 0 } }, runes);
    assert.ok(Math.abs(en.attributes.physicalDmgTakenMul - 0.4) < 1e-6);
    assert.ok(Math.abs(en.attributes.artsDmgTakenMul - 0.4) < 1e-6);
    assert.equal(en.immunities.stun, true);
    assert.equal(en.immunities.sleep, true);

    const st = sim.applyRunesToStage({ options: { initialCost: 10, maxCost: 99, costIncreaseTime: 1 } }, runes);
    assert.equal(st.deployExtraCost, 10);
    assert.equal(st.squadLimit, 7);
    assert.equal(st.deployLimit, 5);
    assert.equal(st.inkTileSpMul, 0.5);
    assert.deepEqual(st.enabledHiddenGroups, ['fish']);
  });

  it('normalizes 0..100 epResistance/epDamageResistance and bypasses phys/arts reduction for ELEMENT & TRUE damage', () => {
    const enemy = {
      alive: true, level: 'ELITE', ep: {}, impair: null, statuses: {},
      attrs: { def: 2000, magicResistance: 60, physicalDmgTakenMul: 0.4, artsDmgTakenMul: 0.4, epResistance: 30, epDamageResistance: 30 },
    };
    const phys = sim.primitives.computeHitDamage(1000, 'PHYSICAL', enemy, 0);
    const arts = sim.primitives.computeHitDamage(1000, 'ARTS', enemy, 0);
    const elem = sim.primitives.computeHitDamage(1000, 'ELEMENT', enemy, 0);
    const real = sim.primitives.computeHitDamage(1000, 'TRUE', enemy, 0);
    assert.ok(Math.abs(phys - 20) < 1e-6);   // 5% floor (50) * 0.4 = 20
    assert.ok(Math.abs(arts - 160) < 1e-6);  // 1000 * 0.4 * 0.4 = 160
    assert.ok(Math.abs(elem - 700) < 1e-6);  // 1000 * (1 - 0.30) = 700
    assert.ok(Math.abs(real - 1000) < 1e-6); // 1000 true damage

    const r = sim.primitives.applyElementBuildup(enemy, 'NERVOUS', 1000, 0);
    assert.ok(Math.abs(r.added - 700) < 1e-6, 'epResistance=30 must mean 30% resist, not 100% immune');
    assert.equal(r.burst, false);
    const r2 = sim.primitives.applyElementBuildup(enemy, 'NERVOUS', 500, 1);
    assert.equal(r2.burst, true);
    assert.ok(Math.abs(r2.burstDamage - 560) < 1e-6); // 800 * (1 - 0.30)
  });

  it('rejects RANGED operator on MELEE tile when stage.mapData is present & honors deployExtraCost + Closure -5 dpFloor', () => {
    const mapData = {
      map: [[0, 1]],
      tiles: [
        { tileKey: 'tile_character', buildableType: 'MELEE' },
        { tileKey: 'tile_wall', buildableType: 'RANGED' },
      ],
    };
    const badPb = {
      stage: { options: { initialCost: 30, maxCost: 99, costIncreaseTime: 1 }, mapData },
      operators: [{ unitId: 'mon', presetId: 'char_4179_monstr', tile: [0, 0] }], // RANGED on MELEE tile!
      enemies: [],
      actions: [{ id: 'A1', unitId: 'mon', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } }],
    };
    const badRes = sim.simulatePlaybook(badPb);
    assert.equal(badRes.passed, false);
    assert.ok(badRes.violations.some((v) => v.type === 'INVALID_TILE_TERRAIN'));

    const goodPb = {
      stage: {
        options: { initialCost: 10, maxCost: 99, costIncreaseTime: 1 },
        mapData,
        runes: [{ key: 'env_deploy_extra_cost', blackboard: [{ key: 'value', value: 10 }] }],
      },
      operators: [{ unitId: 'clo', presetId: 'char_4228_closur', tile: [1, 0], build: { potential: 6 } }], // cost=13, dpFloor=-5 => allowed at 10 DP -> -3 DP!
      enemies: [],
      actions: [{ id: 'A1', unitId: 'clo', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } }],
    };
    const goodRes = sim.simulatePlaybook(goodPb);
    assert.equal(goodRes.passed, true);
    assert.equal(goodRes.deployOrder[0].dpAfter, -3);
  });

  it('verifies regenerated cc5_dimmo_920_top.json: 57 real enemies, zero fake op.skill, legal tiles, 0 leaks & >=5f pause spacing', () => {
    const pbPath = path.join(studioRoot, 'userdata', 'playbooks', 'cc5_dimmo_920_top.json');
    if (!fs.existsSync(pbPath)) return;
    const pb = JSON.parse(fs.readFileSync(pbPath, 'utf8'));
    assert.equal(pb.operators.length, 7);
    assert.equal(pb.enemies.length, 57, 'must contain all 57 real level_crisis_v2_05-01 enemies');
    for (const op of pb.operators) {
      assert.equal(op.skill, undefined, `${op.charId} must not carry fabricated inline skill override`);
    }

    const clientDb = openClientDb({ userdataDir: path.join(studioRoot, 'userdata') });
    try {
      const res = clientDb.simulateWithDb(pb);
      assert.equal(res.passed, true, `920 playbook must pass real-DB sim: ${JSON.stringify(res.violations)}`);
      assert.equal(res.violations.length, 0);
      assert.equal(res.immuneConflicts.length, 0);
      assert.equal(res.enemySummary.filter((e) => !e.alive).length, 57);
      assert.ok(res.compiledTimeline.filter((e) => e.action === 'env_print').length >= 6, '38s 拓印 cycle must run');

      // Ensure no adjacent autoPause nodes violate <5f spacing
      const pauseActions = new Set((pb.actions || []).filter((a) => a.autoPause).map((a) => a.id));
      const pauseFrames = res.compiledTimeline
        .filter((e) => e.actionId && pauseActions.has(e.actionId) && (e.action === 'deploy' || e.action === 'skill'))
        .map((e) => e.frame)
        .sort((a, b) => a - b);
      for (let i = 1; i < pauseFrames.length; i++) {
        assert.ok(pauseFrames[i] - pauseFrames[i - 1] >= 5, `adjacent autoPause <5f: ${pauseFrames[i - 1]} -> ${pauseFrames[i]}`);
      }

      // TimelineTool dual-track export must emit 0 ADJACENT_PAUSE_LT_5F warnings
      const nodes = res.compiledTimeline
        .filter((e) => e.action === 'deploy' || e.action === 'skill' || e.action === 'retreat')
        .map((e) => ({ frame: e.frame, label: `${e.unitId} ${e.action}`, autoPause: !!(e.actionId && pauseActions.has(e.actionId)) }));
      const tt = io.toTimelineToolJson(nodes, { name: pb.name });
      assert.equal((tt.warnings || []).filter((w) => w.code === 'ADJACENT_PAUSE_LT_5F').length, 0);
    } finally {
      clientDb.close();
    }
  });
});
