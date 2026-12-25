'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const C = require('../../src/sim/constants');
const { resolveOperatorStats, filterContractModules } = require('../../src/sim/stat_solver');

describe('constants', () => {
  it('implements C#/.NET banker rounding (roundHalfToEven)', () => {
    assert.equal(C.roundHalfToEven(0.5), 0);
    assert.equal(C.roundHalfToEven(1.5), 2);
    assert.equal(C.roundHalfToEven(2.5), 2);
    assert.equal(C.roundHalfToEven(3.5), 4);
    assert.equal(C.roundHalfToEven(4.5), 4);
    assert.equal(C.roundHalfToEven(7.5), 8);
    assert.equal(C.roundHalfToEven(-0.5), 0);
    assert.equal(C.roundHalfToEven(-1.5), -2);
    assert.equal(C.roundHalfToEven(-2.5), -2);
    assert.equal(C.roundHalfToEven(-3.5), -4);
    assert.equal(C.roundHalfToEven(2.49), 2);
    assert.equal(C.roundHalfToEven(2.51), 3);
    assert.equal(C.roundHalfToEven(1.2 * 30), 36);
  });

  it('calculates attack interval frames with [20, 600] ASPD clamping', () => {
    assert.equal(C.FPS, 30);
    assert.equal(C.calcAttackIntervalFrames(1.0, 100), 30);
    assert.equal(C.calcAttackIntervalFrames(1.2, 100), 36);
    assert.equal(C.calcAttackIntervalFrames(1.5, 100), 45);
    assert.equal(C.calcAttackIntervalFrames(1.0, 120), 25);
    // 1.0 * 30 * 100 / 400 = 7.5 -> 8 (half-to-even)
    assert.equal(C.calcAttackIntervalFrames(1.0, 400), 8);
    // 1.0 * 30 * 100 / 240 = 12.5 -> 12 (half-to-even)
    assert.equal(C.calcAttackIntervalFrames(1.0, 240), 12);
    // clamping below 20 -> 20 (1.0 * 30 * 100 / 20 = 150)
    assert.equal(C.calcAttackIntervalFrames(1.0, 5), 150);
    assert.equal(C.calcAttackIntervalFrames(1.0, -50), 150);
    assert.equal(C.calcAttackIntervalFrames(1.0, 20), 150);
    // clamping above 600 -> 600 (1.0 * 30 * 100 / 600 = 5)
    assert.equal(C.calcAttackIntervalFrames(1.0, 600), 5);
    assert.equal(C.calcAttackIntervalFrames(1.0, 999), 5);
  });

  it('scales windup frames dynamically by live ASPD', () => {
    assert.equal(C.scaleWindupFrames(12, 100, 100), 12);
    assert.equal(C.scaleWindupFrames(12, 100, 150), 8);
    assert.equal(C.scaleWindupFrames(10, 100, 125), 8); // Shu S3 +25 ASPD
    assert.equal(C.scaleWindupFrames(12, 100, 50), 24);
    assert.equal(C.scaleWindupFrames(0, 100, 150), 0);
  });

  it('defines profession bitmasks, buildable masks, and strict element thresholds', () => {
    assert.equal(C.PROFESSION.PIONEER, 1);
    assert.equal(C.PROFESSION.WARRIOR, 2);
    assert.equal(C.PROFESSION.TANK, 4);
    assert.equal(C.PROFESSION.SNIPER, 8);
    assert.equal(C.PROFESSION.CASTER, 16);
    assert.equal(C.PROFESSION.MEDIC, 32);
    assert.equal(C.PROFESSION.SUPPORT, 64);
    assert.equal(C.PROFESSION.SPECIAL, 128);
    assert.equal(C.PROFESSION.TOKEN, 512);
    assert.equal(C.BUILDABLE_MASK.MELEE, 1);
    assert.equal(C.BUILDABLE_MASK.RANGED, 2);
    assert.equal(C.BUILDABLE_MASK.ALL, 3);
    assert.equal(C.ELEMENT_THRESHOLDS.NORMAL, 1000);
    assert.equal(C.ELEMENT_THRESHOLDS.ELITE, 1000);
    assert.equal(C.ELEMENT_THRESHOLDS.BOSS, 2000);
    assert.equal(C.elementThreshold('NORMAL'), 1000);
    assert.equal(C.elementThreshold('ELITE'), 1000);
    assert.equal(C.elementThreshold('BOSS'), 2000);
  });

  it('parses and formats ArkTimelinePlanner time strings identically', () => {
    assert.equal(C.parseTimeInput('25:00'), 750);
    assert.equal(C.parseTimeInput('00:06:03'), 183);
    assert.equal(C.parseTimeInput('6秒03帧'), 183);
    assert.equal(C.parseTimeInput('6s3f'), 183);
    assert.equal(C.parseTimeInput('183f'), 183);
    assert.equal(C.parseTimeInput('6：03'), 183);
    assert.equal(C.parseTimeInput(2.5), 75);
    assert.equal(C.parseTimeInput('1:30'), null); // ff >= 30
    assert.equal(C.parseTimeInput('00:60:00'), null); // ss > 59
    assert.equal(C.parseTimeInput(-1), null);
    assert.equal(C.formatInputFrames(750), '25:00');
    assert.equal(C.formatCompact(183), '6秒03帧');
    assert.equal(C.formatClock(183), '00:06:03');
    assert.equal(C.formatSpoken(183), '6秒03帧');
  });
});

describe('stat_solver', () => {
  function sampleOperator() {
    return {
      char_id: 'char_test_op',
      name_zh: '测试干员',
      profession: 'TANK',
      sub_profession_id: 'guardian',
      rarity: 6,
      position: 'MELEE',
      potential_ranks_json: JSON.stringify([
        { type: 'BUFF', description: '部署费用-1', buff: { attributes: { attributeModifiers: [{ attributeType: 'COST', formulaItem: 'ADDITION', value: -1 }] } } },
        { type: 'BUFF', description: '再部署时间-4秒', buff: { attributes: { attributeModifiers: [{ attributeType: 'RESPAWN_TIME', formulaItem: 'ADDITION', value: -4 }] } } },
        { type: 'BUFF', description: '攻击力+30', buff: { attributes: { attributeModifiers: [{ attributeType: 'ATK', formulaItem: 'ADDITION', value: 30 }] } } },
        { type: 'CUSTOM', description: '第一天赋效果增强', buff: null },
        { type: 'BUFF', description: '部署费用-1', buff: { attributes: { attributeModifiers: [{ attributeType: 'COST', formulaItem: 'ADDITION', value: -1 }] } } }
      ]),
      combat_meta_json: JSON.stringify({
        nationId: 'yan', groupId: 'sui', teamId: null, subPower: ['sub_a'],
        favorKeyFrames: [{ level: 0, data: { blockVolume: -1 } }, { level: 50, data: { atk: 50, def: 60, blockVolume: -1 } }],
        trait: { candidates: [{ phase: 0, level: 1, requiredPotentialRank: 0, blackboard: [{ key: 'base_trait', value: 1 }] }] },
        skills_meta: [
          { skillId: 'sk_1', overrideTokenKey: null },
          { skillId: 'sk_2', overrideTokenKey: 'token_test_s2' }
        ]
      }),
      phases: [
        { phase_index: 0, max_level: 50, range_id: '0-1', attributes_keyframes_json: JSON.stringify([
          { level: 1, data: { maxHp: 1000, atk: 200, def: 200, magicResistance: 10, cost: 18, blockCnt: 2, baseAttackTime: 1.2, attackSpeed: 100, respawnTime: 70 } },
          { level: 50, data: { maxHp: 1500, atk: 300, def: 300, magicResistance: 10, cost: 18, blockCnt: 2, baseAttackTime: 1.2, attackSpeed: 100, respawnTime: 70 } }
        ]) },
        { phase_index: 1, max_level: 80, range_id: '0-1', attributes_keyframes_json: JSON.stringify([
          { level: 1, data: { maxHp: 1500, atk: 300, def: 300, magicResistance: 10, cost: 20, blockCnt: 3, baseAttackTime: 1.2, attackSpeed: 100, respawnTime: 70 } },
          { level: 80, data: { maxHp: 2290, atk: 400, def: 458, magicResistance: 10, cost: 20, blockCnt: 3, baseAttackTime: 1.2, attackSpeed: 100, respawnTime: 70 } }
        ]) },
        { phase_index: 2, max_level: 90, range_id: '0-1', attributes_keyframes_json: JSON.stringify([
          { level: 1, data: { maxHp: 2300, atk: 400, def: 500, magicResistance: 10, cost: 22, blockCnt: 3, baseAttackTime: 1.2, attackSpeed: 100, respawnTime: 70 } },
          { level: 90, data: { maxHp: 3190, atk: 489, def: 589, magicResistance: 10, cost: 22, blockCnt: 3, baseAttackTime: 1.2, attackSpeed: 100, respawnTime: 70 } }
        ]) }
      ],
      talents: [
        { talent_index: 0, name_zh: '天赋1', candidates_json: JSON.stringify([
          { phase: 2, level: 1, required_potential_rank: 0, blackboard: [{ key: 'power', value: 10 }] },
          { phase: 2, level: 1, required_potential_rank: 4, blackboard: [{ key: 'power', value: 12 }] }
        ]) }
      ],
      skills: [
        { skill_id: 'sk_1', skill_index: 1, name_zh: '技能1', sp_type: 'INCREASE_WITH_TIME', skill_type: 'AUTO', hidden_blackboard_keys_json: JSON.stringify([{ key: 'hidden_k' }]),
          levels_json: JSON.stringify(Array.from({ length: 10 }, (_, i) => ({
            level: i + 1, duration: 0, skill_type: 'AUTO',
            sp_data: { spType: 'INCREASE_WITH_TIME', initSp: 0, spCost: 12 - i, maxChargeTime: i >= 7 ? 3 : 1 },
            blackboard: [{ key: 'atk_scale', value: 1 + 0.1 * (i + 1) }]
          }))) },
        { skill_id: 'sk_2', skill_index: 2, name_zh: '技能2', sp_type: 'INCREASE_WITH_TIME', skill_type: 'MANUAL', hidden_blackboard_keys_json: '[]',
          levels_json: JSON.stringify(Array.from({ length: 10 }, (_, i) => ({
            level: i + 1, duration: 20 + i, skill_type: 'MANUAL',
            sp_data: { spType: 'INCREASE_WITH_TIME', initSp: 10 + i, spCost: 40 - i, maxChargeTime: 1 },
            blackboard: [{ key: 'atk', value: 0.5 + 0.05 * i }]
          }))) }
      ],
      modules: [
        { equip_id: 'uniequip_001', type_name: 'ORIGINAL', name_zh: '空证章', phases_json: '[]' },
        { equip_id: 'uniequip_isw', type_name: 'ISW-A', name_zh: '肉鸽模组', phases_json: '[]' },
        { equip_id: 'uniequip_ra', type_name: 'RA-X', name_zh: '生息模组', phases_json: '[]' },
        { equip_id: 'uniequip_so', type_name: 'SO-Y', name_zh: '卫戍模组', phases_json: '[]' },
        { equip_id: 'uniequip_002', type_name: 'GUA-D', name_zh: 'Δ模组', phases_json: JSON.stringify([
          { equip_level: 1, attribute_blackboard: [{ key: 'max_hp', value: 150 }, { key: 'atk', value: 20 }], parts: [
            { target: 'TRAIT', trait_candidates: [{ unlock_condition: { phase: 'PHASE_2', level: 60 }, required_potential_rank: 0, blackboard: [{ key: 'mod_trait', value: 1.15 }] }] }
          ] },
          { equip_level: 3, attribute_blackboard: [{ key: 'max_hp', value: 300 }, { key: 'atk', value: 50 }], parts: [
            { target: 'TALENT_DATA_ONLY', talent_candidates: [
              { talent_index: 0, unlock_condition: { phase: 'PHASE_2', level: 60 }, required_potential_rank: 0, blackboard: [{ key: 'power', value: 15 }] },
              { talent_index: 0, unlock_condition: { phase: 'PHASE_2', level: 60 }, required_potential_rank: 4, blackboard: [{ key: 'power', value: 18 }] }
            ] }
          ] }
        ]) }
      ]
    };
  }

  it('filters out ORIGINAL and ISW-/RA-/SO- modules and maps *-D to Δ', () => {
    const filtered = filterContractModules(sampleOperator().modules);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].equipId, 'uniequip_002');
    assert.equal(filtered[0].branch, 'Δ');
  });

  it('interpolates elite/level, trust (incl. compact favorKeyFrames), potential 1..6, module, skill M1-M3', () => {
    const rec = sampleOperator();
    // E2 Lv45 (midway between 1 and 90 -> t = 44/89), pot 1, trust 50%, S1 M1 (lv8), no module
    const r1 = resolveOperatorStats(rec, { charId: 'char_test_op', elite: 2, level: 45, potential: 1, trust: 50, skillIndex: 1, skillLevel: 8, moduleId: null, moduleLevel: 0 });
    assert.equal(r1.atk, Math.round(400 + 89 * 44 / 89) + 25); // 444 + 25 = 469
    assert.equal(r1.def, Math.round(500 + 89 * 44 / 89) + 30); // 544 + 30 = 574
    assert.equal(r1.cost, 22);
    assert.equal(r1.respawnTime, 70);
    assert.equal(r1.maxChargeTime, 3); // M1 unlocks 3 charges
    assert.equal(r1.spCost, 5); // 12 - 7
    assert.deepEqual(r1.hiddenBlackboardKeys, ['hidden_k']);
    assert.equal(r1.talents[0].blackboard.power, 10);
    assert.equal(r1.factions.nationId, 'yan');
    assert.equal(r1.factions.groupId, 'sui');
    assert.deepEqual(r1.factions.subPower, ['sub_a']);

    // E2 Lv90, pot 6, trust 200 (capped at 100), S2 M3 (lv10), Δ module lv3
    const r6 = resolveOperatorStats(rec, { charId: 'char_test_op', elite: 2, level: 90, potential: 6, trust: 200, skillIndex: 2, skillLevel: 10, moduleId: 'uniequip_002', moduleLevel: 3 });
    assert.equal(r6.cost, 20); // 22 - 1 (pot2) - 1 (pot6)
    assert.equal(r6.respawnTime, 66); // 70 - 4 (pot3)
    assert.equal(r6.atk, 489 + 50 + 30 + 50); // base + trust + pot4 + mod3 = 619
    assert.equal(r6.maxHp, 3190 + 300); // base + mod3
    assert.equal(r6.talents[0].blackboard.power, 18); // mod3 + pot5 talent upgrade
    assert.equal(r6.activeModule.branch, 'Δ');
    assert.equal(r6.overrideTokenKey, 'token_test_s2');
    assert.equal(r6.durationSec, 29);
    assert.equal(r6.spInit, 19);
    assert.equal(r6.spCost, 31);
  });

  it('rejects out-of-range potentials (forces 1..6 contract)', () => {
    const rec = sampleOperator();
    assert.throws(() => resolveOperatorStats(rec, { potential: 0 }), RangeError);
    assert.throws(() => resolveOperatorStats(rec, { potential: 7 }), RangeError);
  });

  it('resolves real operators directly from akmujica_client.db (if present)', () => {
    const dbPath = path.resolve(__dirname, '../../resources/akmujica_client.db');
    if (!fs.existsSync(dbPath)) return;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    function loadOp(charId) {
      const op = db.prepare('select * from operators where char_id = ?').get(charId);
      op.phases = db.prepare('select * from operator_phases where char_id = ? order by phase_index').all(charId);
      op.skills = db.prepare('select * from operator_skills where char_id = ? order by skill_index').all(charId);
      op.talents = db.prepare('select * from operator_talents where char_id = ? order by talent_index').all(charId);
      op.modules = db.prepare('select * from operator_modules where char_id = ?').all(charId);
      return op;
    }
    const shuRec = loadOp('char_2025_shu');
    assert.equal(filterContractModules(shuRec.modules).every((m) => m.typeName !== 'ORIGINAL'), true);
    const shuP1 = resolveOperatorStats(shuRec, { elite: 2, level: 90, potential: 1, trust: 100, skillIndex: 3, skillLevel: 10 });
    const shuP6 = resolveOperatorStats(shuRec, { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 3, skillLevel: 10, moduleId: 'uniequip_002_shu', moduleLevel: 3 });
    assert.equal(shuP1.cost, 22);
    assert.equal(shuP1.atk, 479 + 50);
    assert.equal(shuP1.def, 602 + 60);
    assert.equal(shuP6.cost, 20);
    assert.equal(shuP6.atk, 479 + 50 + 25 + 50);
    assert.equal(shuP6.factions.groupId, 'sui');
    assert.equal(shuP6.spInit, 30);
    assert.equal(shuP6.spCost, 45);
    assert.equal(shuP6.durationSec, 30);

    const phatmRec = loadOp('char_1042_phatm2');
    const phatmS2 = resolveOperatorStats(phatmRec, { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 2, skillLevel: 10 });
    const phatmS3 = resolveOperatorStats(phatmRec, { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 3, skillLevel: 10 });
    assert.equal(phatmS2.overrideTokenKey, 'token_10054_phatm2_encdool');
    assert.equal(phatmS3.overrideTokenKey, 'token_10055_phatm2_mndclv');
    db.close();
  });
});
