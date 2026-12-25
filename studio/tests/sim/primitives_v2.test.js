'use strict';
/**
 * Tests for Stage 1:
 *  - All 16 canonical simulation primitives & Chinese auto-normalization
 *  - Validation gate (blackboard traceability for AI llm_draft)
 *  - Runtime physics for new primitives: DEBUFF_SHRED, DISPLACE_FORCE, HEAL_SHIELD,
 *    UNDYING_SANCTUARY, SP_BATTERY, REDEPLOY_MOD, AMMO_COUNT, STEALTH_REVEAL
 *  - Full 473-operator compiled primitives dry-run gate in forward_sim.js (zero throws!)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const sim = require('../../src/sim');
const { openClientDb } = require('../../src/db/client_db');

const PC = sim.primitiveCatalog;
const CLIENT_DB_PATH = path.resolve(__dirname, '../../resources/akmujica_client.db');

describe('Bilingual Simulation Primitives (16 types + 473-operator dry-run gate)', () => {
  it('normalizes Chinese primitive names and aliases to canonical codes', () => {
    assert.equal(PC.CANONICAL_CODES.length, 16);
    assert.equal(PC.normalizePrimitiveCode('控场窗口'), 'CONTROL_SPAN');
    assert.equal(PC.normalizePrimitiveCode('削弱增伤'), 'DEBUFF_SHRED');
    assert.equal(PC.normalizePrimitiveCode('力度位移'), 'DISPLACE_FORCE');
    assert.equal(PC.normalizePrimitiveCode('治疗护盾'), 'HEAL_SHIELD');
    assert.equal(PC.normalizePrimitiveCode('免死庇护'), 'UNDYING_SANCTUARY');
    assert.equal(PC.normalizePrimitiveCode('技力充能'), 'SP_BATTERY');
    assert.equal(PC.normalizePrimitiveCode('再部署修正'), 'REDEPLOY_MOD');
    assert.equal(PC.normalizePrimitiveCode('弹药制结算'), 'AMMO_COUNT');
    assert.equal(PC.normalizePrimitiveCode('反隐视野'), 'STEALTH_REVEAL');
    assert.equal(PC.normalizePrimitiveCode('召唤物协同'), 'SUMMON_TOKEN');
    assert.equal(PC.normalizePrimitiveCode('特殊机制备注'), 'CUSTOM_NOTE');
    assert.equal(PC.normalizePrimitiveCode('破甲'), 'DEBUFF_SHRED');
    assert.equal(PC.normalizePrimitiveCode('反隐'), 'STEALTH_REVEAL');

    const norm = PC.normalizePrimitiveEffect({
      primitiveZh: '削弱增伤',
      on: 'hit',
      params: { defShredPct: 0.4, fragile: 0.3, durationSec: 6 },
      bbKeys: ['def_penetrate', 'damage_scale'],
      source: 'verified',
    });
    assert.equal(norm.primitive, 'DEBUFF_SHRED');
    assert.equal(norm.primitiveZh, '削弱增伤');
    assert.equal(norm.defShredPct, 0.4);
    assert.equal(norm.fragile, 0.3);
    assert.equal(norm.source, 'verified');
  });

  it('rejects hallucinated llm_draft multipliers via blackboard validation gate', () => {
    const good = PC.validatePrimitiveEffect(
      { primitive: '削弱增伤', params: { defShredPct: 0.5, durationSec: 10 }, bbKeys: ['def', 'duration'], source: 'llm_draft' },
      { enforceBlackboardTrace: true, blackboard: { def: -0.5, duration: 10 } }
    );
    assert.equal(good.valid, true);

    const bad = PC.validatePrimitiveEffect(
      { primitive: 'DEBUFF_SHRED', params: { defShredPct: 0.9, durationSec: 10 }, bbKeys: ['def', 'duration'], source: 'llm_draft' },
      { enforceBlackboardTrace: true, blackboard: { def: -0.5, duration: 10 } }
    );
    assert.equal(bad.valid, false);
    assert.ok(bad.errors.some((e) => e.includes('无法回溯')));
  });

  it('executes DEBUFF_SHRED, AMMO_COUNT, STEALTH_REVEAL, DISPLACE_FORCE, SP_BATTERY, REDEPLOY_MOD in forward_sim', () => {
    const baseRoute = { startPosition: { col: 6, row: 1 }, endPosition: { col: 0, row: 1 }, checkpoints: [] };
    const pb = {
      id: 'prim_v2_physics',
      stage: { options: { initialCost: 50, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.25 }, runes: [] },
      operators: [
        {
          unitId: 'shred_ammo',
          tile: [3, 1],
          rangeTiles: 4,
          damageType: 'PHYSICAL',
          stats: {
            charId: 'shred_ammo', nameZh: '破甲弹药手', profession: 'SNIPER', position: 'RANGED',
            maxHp: 1500, atk: 600, def: 120, magicResistance: 0, cost: 14, blockCnt: 1,
            baseAttackTime: 1.0, attackSpeed: 100, respawnTime: 70,
            spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL', spInit: 10, spCost: 10, durationSec: 0, maxChargeTime: 1,
          },
          skill: {
            spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL', spInit: 10, spCost: 10, durationSec: 0,
            mods: { atkScale: 1.5 },
            effects: [
              // Notice Chinese primitive names directly accepted by simulator!
              { primitive: '弹药制结算', params: { ammo: 3 } },
              { primitive: '削弱增伤', on: 'hit', params: { defShredPct: 0.6, fragile: 0.4, durationSec: 10 } },
              { primitive: '反隐视野', on: 'activate', params: { radius: 4.5, durationSec: 15 } },
            ],
          },
        },
        {
          unitId: 'pusher_battery',
          tile: [2, 1],
          rangeTiles: 4,
          damageType: 'PHYSICAL',
          stats: {
            charId: 'pusher_battery', nameZh: '推拉充电手', profession: 'SPECIAL', position: 'MELEE',
            maxHp: 2200, atk: 400, def: 300, magicResistance: 0, cost: 16, blockCnt: 2,
            baseAttackTime: 1.2, attackSpeed: 100, respawnTime: 70,
            spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL', spInit: 10, spCost: 10, durationSec: 5, maxChargeTime: 1,
          },
          talentEffects: [
            { primitive: '再部署修正', params: { respawnMul: 0.5, retreatRefundRatio: 0.8 } },
          ],
          skill: {
            spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL', spInit: 10, spCost: 10, durationSec: 5,
            effects: [
              { primitive: '力度位移', on: 'activate', params: { direction: 'push', forceLevel: 3, radius: 4 } },
              { primitive: '技力充能', on: 'activate', params: { spAmount: 5, targetScope: 'allies', radius: 4 } },
              { primitive: '治疗护盾', on: 'activate', params: { shieldAmount: 1000, durationSec: 8 } },
              { primitive: '免死庇护', on: 'activate', params: { undyingSec: 6, sanctuary: 0.35 } },
            ],
          },
        },
      ],
      enemies: [
        {
          id: 'stealth_heavy',
          enemyId: 'enemy_stealth_test',
          name: '隐匿重甲测试体',
          level: 'ELITE',
          stealth: true,
          spawnFrame: 30,
          attributes: { maxHp: 2200, atk: 300, def: 900, magicResistance: 0, moveSpeed: 0.6, massLevel: 2 },
          immunities: {},
          route: baseRoute,
        },
      ],
      actions: [
        { id: 'A1', unitId: 'shred_ammo', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'A2', unitId: 'pusher_battery', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 10 } },
        { id: 'A3', unitId: 'shred_ammo', action: 'skill', intent: { kind: 'FIXED_FRAME', frame: 40 } },
        { id: 'A4', unitId: 'pusher_battery', action: 'skill', intent: { kind: 'FIXED_FRAME', frame: 60 } },
        { id: 'A5', unitId: 'pusher_battery', action: 'retreat', intent: { kind: 'FIXED_FRAME', frame: 240 } },
      ],
      objectives: { kills: [{ enemyId: 'stealth_heavy', byFrame: 600 }] },
    };

    const res = sim.simulatePlaybook(pb);
    assert.equal(res.passed, true, JSON.stringify(res.violations));
    // Stealth enemy was revealed and shredded to death
    assert.ok(res.compiledTimeline.some((e) => e.action === 'enemy_killed' && e.enemyId === 'stealth_heavy'));
    // Ammo skill consumed all 3 rounds and ended with reason 'ammo'
    assert.ok(res.compiledTimeline.some((e) => e.action === 'skill_end' && e.unitId === 'shred_ammo' && e.detail === 'ammo'));
    // Force displace event emitted
    assert.ok(res.compiledTimeline.some((e) => e.action === 'force_displace' && e.enemyId === 'stealth_heavy'));
    // Retreat refunded 80% of 16 DP = floor(12.8) = 12 DP (vs standard 50% = 8 DP)
    const retEv = res.compiledTimeline.find((e) => e.action === 'retreat' && e.unitId === 'pusher_battery');
    assert.ok(retEv && retEv.refund === 12, `expected 12 DP refund, got ${JSON.stringify(retEv)}`);
  });

  it('dry-runs all 473 DB operators with compiled bilingual primitives in forward_sim without throwing', () => {
    const db = openClientDb({ dbPath: CLIENT_DB_PATH });
    try {
      const ops = db.listOperators();
      assert.equal(ops.length, 473);
      const allPrims = db.listAllOperatorPrimitives();
      assert.ok(allPrims.length >= 2000, `expected >= 2000 compiled primitives, got ${allPrims.length}`);

      // Batch 473 operators in groups of 12 through real DB hydration + 30 FPS forward_sim
      const route = { startPosition: { col: 5, row: 1 }, endPosition: { col: 0, row: 1 }, checkpoints: [] };
      let totalSimulatedOps = 0;
      for (let i = 0; i < ops.length; i += 12) {
        const chunk = ops.slice(i, i + 12);
        const pb = {
          id: `dryrun_batch_${i}`,
          maxFrames: 450,
          stage: { options: { initialCost: 99, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.5 }, runes: [] },
          operators: chunk.map((o, idx) => ({
            unitId: o.charId,
            charId: o.charId,
            skillIndex: o.rarity >= 6 ? 3 : (o.rarity >= 4 ? 2 : 1),
            tile: [1 + (idx % 4), Math.floor(idx / 4)],
          })),
          enemies: [
            {
              id: 'dummy_e',
              enemyId: 'dummy',
              name: '木桩',
              level: 'NORMAL',
              spawnFrame: 30,
              attributes: { maxHp: 50000, atk: 100, def: 100, magicResistance: 10, moveSpeed: 0.2, massLevel: 1 },
              immunities: {},
              route,
            },
          ],
          actions: chunk.flatMap((o, idx) => [
            { id: `d_${idx}`, unitId: o.charId, action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: idx * 2 } },
            { id: `s_${idx}`, unitId: o.charId, action: 'skill', intent: { kind: 'READY_ON_SP' }, optional: true },
          ]),
          objectives: { allowLeaks: true },
        };
        const res = db.simulateWithDb(pb);
        assert.ok(res && typeof res.totalFrames === 'number');
        totalSimulatedOps += chunk.length;
      }
      assert.equal(totalSimulatedOps, 473);
    } finally {
      db.close();
    }
  });

  it('strictly separates X / Y / Δ / α / β modules and binds ONLY the equipped contract module primitives', () => {
    // 1. Branch mapping & contract filtering
    assert.equal(sim.statSolver.moduleBranch('GUA-X'), 'X');
    assert.equal(sim.statSolver.moduleBranch('GUA-Y'), 'Y');
    assert.equal(sim.statSolver.moduleBranch('MSC-D'), 'Δ');
    assert.equal(sim.statSolver.moduleBranch('ISW-A'), 'α');
    assert.equal(sim.statSolver.moduleBranch('RA-A'), 'α');
    assert.equal(sim.statSolver.moduleBranch('ISW-B'), 'β');

    const filtered = sim.statSolver.filterContractModules([
      { equipId: 'm_orig', typeName: 'ORIGINAL' },
      { equipId: 'm_x', typeName: 'MSC-X' },
      { equipId: 'm_y', typeName: 'MSC-Y' },
      { equipId: 'm_d', typeName: 'MSC-D' },
      { equipId: 'm_alpha', typeName: 'ISW-A' },
      { equipId: 'm_ra', typeName: 'RA-A' },
      { equipId: 'm_so', typeName: 'SO-A' },
    ]);
    assert.deepEqual(filtered.map((m) => `${m.equipId}:${m.branch}`), ['m_x:X', 'm_y:Y', 'm_d:Δ']);

    // 2. Real DB hydration strictly binds ONLY the equipped moduleId (never mixes X/Y/Δ or unequipped modules)
    const db = openClientDb({ dbPath: CLIENT_DB_PATH });
    try {
      // Find a real DB operator that has >= 2 contract-valid module primitives across different equipIds
      const allPrims = db.listAllOperatorPrimitives().filter((p) => p.scope === 'module');
      const byChar = new Map();
      for (const p of allPrims) {
        if (!byChar.has(p.charId)) byChar.set(p.charId, new Set());
        byChar.get(p.charId).add(p.scopeId);
      }
      const multiModEntry = [...byChar.entries()].find(([, mods]) => mods.size >= 2);
      assert.ok(multiModEntry, 'expected at least one multi-module operator with compiled module primitives');
      const [charId, modSet] = multiModEntry;
      const [modA, modB] = [...modSet];

      const makePb = (moduleId, moduleLevel) => ({
        stage: { options: { initialCost: 20, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.5 }, runes: [] },
        operators: [{ unitId: charId, charId, tile: [3, 3], build: { elite: 2, level: 90, potential: 6, skillIndex: 3, skillLevel: 10, moduleId, moduleLevel } }],
        enemies: [],
        actions: [],
      });

      const hNone = db.hydratePlaybookForSim(makePb(null, 0));
      assert.equal((hNone.operators[0].talentEffects || []).filter((e) => e.scope === 'module').length, 0);

      const hModA = db.hydratePlaybookForSim(makePb(modA, 3));
      const modPrimsA = (hModA.operators[0].talentEffects || []).filter((e) => e.scope === 'module');
      assert.ok(modPrimsA.length > 0 && modPrimsA.every((e) => e.scopeId === modA));

      const hModB = db.hydratePlaybookForSim(makePb(modB, 3));
      const modPrimsB = (hModB.operators[0].talentEffects || []).filter((e) => e.scope === 'module');
      assert.ok(modPrimsB.length > 0 && modPrimsB.every((e) => e.scopeId === modB));
    } finally {
      db.close();
    }
  });
});
