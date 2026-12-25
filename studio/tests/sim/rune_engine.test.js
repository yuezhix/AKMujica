'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { PROFESSION } = require('../../src/sim/constants');
const { applyRunesToStage, applyRunesToOperator, applyRunesToEnemy, computeRedeployCost } = require('../../src/sim/rune_engine');

describe('rune_engine', () => {
  it('applies enemy_attribute_mul as a multiplicative chain (value=1.0 NEVER doubles HP)', () => {
    const enemy = { enemyId: 'enemy_boss', level: 'BOSS', attributes: { maxHp: 10000, atk: 500, def: 400 } };
    const rUnchanged = applyRunesToEnemy(enemy, [
      { key: 'enemy_attribute_mul', blackboard: [{ key: 'max_hp', value: 1.0 }] }
    ]);
    assert.equal(rUnchanged.attributes.maxHp, 10000);

    const rChain = applyRunesToEnemy(enemy, [
      { key: 'enemy_attribute_mul', blackboard: [{ key: 'max_hp', value: 1.2 }, { key: 'atk', value: 1.25 }] },
      { key: 'enemy_attribute_mul', blackboard: [{ key: 'max_hp', value: 1.5 }] },
      { key: 'enemy_attribute_add', blackboard: [{ key: 'def', value: 200 }] }
    ]);
    assert.equal(Math.round(rChain.attributes.maxHp), 18000); // 10000 * 1.2 * 1.5 (NOT 10000*(1+1.2+1.5)=37000!)
    assert.equal(rChain.attributes.atk, 625);
    assert.equal(rChain.attributes.def, 600);
  });

  it('honors pipe-delimited enemy whitelist in blackboard.enemy', () => {
    const runes = [
      { key: 'enemy_attribute_mul', blackboard: [{ key: 'enemy', valueStr: 'enemy_a|enemy_b' }, { key: 'max_hp', value: 2.0 }] }
    ];
    const ea = applyRunesToEnemy({ enemyId: 'enemy_a', attributes: { maxHp: 1000 } }, runes);
    const eb = applyRunesToEnemy({ enemyId: 'enemy_b', attributes: { maxHp: 1000 } }, runes);
    const ec = applyRunesToEnemy({ enemyId: 'enemy_c', attributes: { maxHp: 1000 } }, runes);
    assert.equal(ea.attributes.maxHp, 2000);
    assert.equal(eb.attributes.maxHp, 2000);
    assert.equal(ec.attributes.maxHp, 1000);
  });

  it('scales and deep-merges enemy talentBlackboard via enemy_talent_blackb_mul & ebuff_talent_blackb', () => {
    const enemy = {
      enemyId: 'enemy_boss',
      attributes: { maxHp: 50000 },
      talentBlackboard: { 'Shield.hp': 10000, phase2: { invuln: 5, keep: 42 } }
    };
    const res = applyRunesToEnemy(enemy, [
      { key: 'enemy_talent_blackb_mul', blackboard: [{ key: 'Shield.hp', value: 2.0 }, { key: 'phase2.invuln', value: 1.5 }] },
      { key: 'ebuff_talent_blackb', blackboard: [{ key: 'phase2.extra_def', value: 500 }] }
    ]);
    assert.equal(res.talentBlackboard['Shield.hp'], 20000);
    assert.equal(res.talentBlackboard.phase2.invuln, 7.5);
    assert.equal(res.talentBlackboard.phase2.keep, 42);
    assert.equal(res.talentBlackboard.phase2.extra_def, 500);
    // Original enemy object untouched
    assert.equal(enemy.talentBlackboard['Shield.hp'], 10000);
  });

  it('enforces professionMask (incl. TOKEN=512) and buildableMask (MELEE/RANGED)', () => {
    const token = { charId: 'token_1', profession: 'TOKEN', position: 'MELEE', cost: 5, atk: 500, respawnTime: 20 };
    const caster = { charId: 'char_caster', profession: 'CASTER', position: 'RANGED', cost: 20, atk: 600, respawnTime: 70 };
    const tank = { charId: 'char_tank', profession: 'TANK', position: 'MELEE', cost: 22, atk: 500, respawnTime: 70 };

    const runes = [
      { key: 'char_cost_mul', professionMask: PROFESSION.TOKEN, buildableMask: 'ALL', blackboard: [{ key: 'value', value: 2.0 }] },
      { key: 'char_attribute_mul', professionMask: 1023, buildableMask: 'RANGED', blackboard: [{ key: 'atk', value: 0.7 }] },
      { key: 'char_respawntime_mul', professionMask: PROFESSION.TANK, buildableMask: 'MELEE', blackboard: [{ key: 'value', value: 1.5 }] }
    ];
    assert.equal(applyRunesToOperator(token, runes, 0).cost, 10);
    assert.equal(applyRunesToOperator(caster, runes, 0).cost, 20);
    assert.equal(applyRunesToOperator(caster, runes, 0).atk, 420);
    assert.equal(applyRunesToOperator(tank, runes, 0).atk, 500);
    assert.equal(applyRunesToOperator(tank, runes, 0).respawnTime, 105);
  });

  it('follows strict real-game DP order: costAfterPot -> char_cost_add/mul -> redeploy 1x/floor(1.5x)/2x', () => {
    // costAfterPot = 10, +3 add = 13, *1.5 mul = 19.5 -> banker's round = 20
    const op = { charId: 'char_x', profession: 'SNIPER', position: 'RANGED', cost: 10, respawnTime: 70 };
    const runes = [
      { key: 'char_cost_add', professionMask: 1023, buildableMask: 'ALL', blackboard: [{ key: 'cost', value: 3 }] },
      { key: 'char_cost_mul', professionMask: 1023, buildableMask: 'ALL', blackboard: [{ key: 'cost', value: 1.5 }] }
    ];
    assert.equal(applyRunesToOperator(op, runes, 0).cost, 20);
    assert.equal(applyRunesToOperator(op, runes, 1).cost, 30);
    assert.equal(applyRunesToOperator(op, runes, 2).cost, 40);

    // Odd base cost = 11 -> 1st = 11, 2nd = floor(11 * 1.5) = 16, 3rd = 22, 4th = 22
    assert.equal(computeRedeployCost(11, 0), 11);
    assert.equal(computeRedeployCost(11, 1), 16);
    assert.equal(computeRedeployCost(11, 2), 22);
    assert.equal(computeRedeployCost(11, 3), 22);

    // Verify order differs from naive redeploy-before-mul:
    // costAfterPot = 9, +0, *1.5 = 13.5 -> roundHalfToEven = 14 -> 2nd deploy = 21
    // (Whereas naive redeploy-first: floor(9*1.5)=13 -> 13*1.5=19.5 -> 20)
    const opOdd = { charId: 'char_y', profession: 'SNIPER', position: 'RANGED', cost: 9, respawnTime: 70 };
    const mulOnly = [{ key: 'char_cost_mul', professionMask: 1023, buildableMask: 'ALL', blackboard: [{ key: 'value', value: 1.5 }] }];
    assert.equal(applyRunesToOperator(opOdd, mulOnly, 0).baseDeployCost, 14);
    assert.equal(applyRunesToOperator(opOdd, mulOnly, 1).cost, 21);
  });

  it('applies stage runes: global_forbid_location, cbuff_max_cost, global_cost_recovery_mul & crisis packedRune', () => {
    const stage = { options: { initialCost: 10, maxCost: 99, costIncreaseTime: 1.0 } };
    const runes = [
      { key: 'global_forbid_location', blackboard: [{ key: 'x', value: 3 }, { key: 'y', value: 4 }] },
      { key: 'cbuff_max_cost', blackboard: [{ key: 'value', value: -30 }] },
      { key: 'global_cost_recovery_mul', blackboard: [{ key: 'scale', value: 0.5 }] }
    ];
    const out = applyRunesToStage(stage, runes);
    assert.equal(out.moveMultiplier, 0.5);
    assert.equal(out.maxCost, 69);
    assert.equal(out.dpMilliPerSec, 500);
    assert.deepEqual(out.forbiddenTiles, [[3, 4]]);

    // Real Arknights crisis_v2 `location` strings use `(row,col)` -> normalized to `[col, row]`
    const forbidRow5 = applyRunesToStage(stage, [
      { key: 'global_forbid_location', blackboard: [{ key: 'location', valueStr: '(5,2)|(5,10)' }] }
    ]);
    assert.deepEqual(forbidRow5.forbiddenTiles, [[2, 5], [10, 5]]);

    // crisis_v2 packedRune with selector
    const packed = {
      packedRune: {
        runes: [{ key: 'char_attribute_add', selector: { buildableMask: 'MELEE' }, blackboard: [{ key: 'attack_speed', value: -40 }] }]
      }
    };
    const melee = applyRunesToOperator({ charId: 'c1', profession: 'WARRIOR', position: 'MELEE', attackSpeed: 100, cost: 15 }, [packed], 0);
    const ranged = applyRunesToOperator({ charId: 'c2', profession: 'SNIPER', position: 'RANGED', attackSpeed: 100, cost: 15 }, [packed], 0);
    assert.equal(melee.attackSpeed, 60);
    assert.equal(ranged.attackSpeed, 100);
  });
});
