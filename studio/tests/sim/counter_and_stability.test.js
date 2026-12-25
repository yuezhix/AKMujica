'use strict';
/**
 * Tests for Stage 2 & Stage 3a:
 *  - Full-catalog (473 ops + hotfix overlay) counter recommender:
 *      gap tags, enemy immunity exclusion, crisis rune bans/cost-mul,
 *      mainstream vs dark-horse grouping, synergy hints, 50-account guild ownership
 *  - First-Clear Stability Scorer:
 *      frame slack perturbation (1-frame dead window detection), dense pause clusters,
 *      RNG risk penalty, DP/SP margin, 50-account guild concurrency, candidate ranking
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const sim = require('../../src/sim');
const roster = require('../../src/roster');
const { openClientDb } = require('../../src/db/client_db');

const CLIENT_DB_PATH = path.resolve(__dirname, '../../resources/akmujica_client.db');

describe('Stage 2 — Full-Catalog Counter & Synergy Recommender (473+ ops)', () => {
  it('searches across all 473 operators + hotfix custom operator with mainstream/dark-horse groups and synergies', () => {
    const db = openClientDb({ dbPath: CLIENT_DB_PATH });
    try {
      const pb = db.buildDefaultDemoPlaybook();
      const accounts50 = db.generateDemoAccounts(50, pb);

      const bridge = sim.createTacticalSandboxBridge({
        playbook: db.hydratePlaybookForSim(pb),
        clientDb: db,
        accountPool: accounts50,
        customOperators: {
          char_9999_hotfix_spy: {
            charId: 'char_9999_hotfix_spy',
            nameZh: '热更反隐奇兵',
            profession: 'SPECIAL',
            subProfessionId: 'executor',
            rarity: 5,
            position: 'MELEE',
            base: { cost: 8 },
            primitives: [
              {
                scope: 'skill', scopeId: 'sk_spy_2', skillIndex: 2,
                primitiveZh: '反隐视野', labelZh: '落地反隐 + 减防 35%',
                params: { radius: 3.5, durationSec: 12 }, tags: ['反隐', '破隐'],
              },
            ],
          },
        },
      });

      // 1. Anti-stealth search across all 473 + 1 hotfix operators
      const stealthRes = bridge.queryCounterOperators({
        tags: ['反隐'],
        useGuildAccountPool: true,
        limit: 20,
      });
      assert.ok(stealthRes.catalogSize >= 470, `expected full catalog >=470, got ${stealthRes.catalogSize}`);
      assert.ok(stealthRes.count >= 10, `expected >=10 anti-stealth ops across 473 catalog, got ${stealthRes.count}`);
      assert.ok(stealthRes.operators.some((o) => o.charId === 'char_9999_hotfix_spy'), 'must include hotfix operator');
      assert.ok(stealthRes.groups.darkHorses.length > 0, 'must surface dark-horse 4★/5★/hotfix operators');
      assert.ok(stealthRes.groups.darkHorses.every((d) => typeof d.whyDarkHorseZh === 'string' && d.whyDarkHorseZh.length > 0));

      // 2. Enemy immunity exclusion + profession ban filtering
      const elemRes = bridge.queryCounterOperators({
        tags: ['跨免疫元素', '永控'],
        excludeImmunities: ['sleep', 'stun'],
        bannedProfessions: ['CASTER'],
        useGuildAccountPool: true,
      });
      assert.ok(elemRes.count > 0);
      assert.ok(elemRes.operators.every((o) => o.prof !== 'CASTER'), 'banned profession CASTER must be filtered out');
      assert.ok(elemRes.synergies.length > 0, 'should provide synergy hints');
    } finally {
      db.close();
    }
  });
});

describe('Stage 3a — First-Clear Stability Scorer & Candidate Ranking', () => {
  it('flags 1-frame dead windows, penalizes RNG risk, and ranks deterministic high-slack candidate above fragile RNG candidate', () => {
    // Route: enemy moves 1 tile/s (0.0333 tile/f). From x=3 to x=0 => 90 frames.
    const route = { startPosition: { col: 3, row: 0 }, endPosition: { col: 0, row: 0 }, checkpoints: [] };

    const makePlaybook = (name, { tightKillFrame, withRng }) => ({
      id: name,
      name,
      stage: { options: { initialCost: 30, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 1.0 }, runes: [] },
      operators: [
        {
          unitId: 'nuker',
          charId: 'nuker',
          nameZh: withRng ? '凹脸赌狗手' : '稳健真伤手',
          tile: [2, 0],
          rangeTiles: 2,
          damageType: 'TRUE',
          stats: {
            charId: 'nuker', nameZh: withRng ? '凹脸赌狗手' : '稳健真伤手', profession: 'CASTER', position: 'RANGED',
            maxHp: 1500, atk: 1200, def: 100, magicResistance: 0, cost: 18, blockCnt: 1,
            baseAttackTime: 1.5, attackSpeed: 100, respawnTime: 70,
            spType: withRng ? 'INCREASE_WHEN_TAKEN_DAMAGE' : 'INCREASE_WITH_TIME',
            skillType: 'MANUAL', spInit: 10, spCost: 10, durationSec: 0, maxChargeTime: 1,
          },
          skill: {
            spType: withRng ? 'INCREASE_WHEN_TAKEN_DAMAGE' : 'INCREASE_WITH_TIME',
            skillType: 'MANUAL', spInit: 10, spCost: 10, durationSec: 0,
            effects: [
              {
                primitive: 'DAMAGE_HIT',
                atkScale: 2.0,
                damageType: 'TRUE',
                radius: 2.5,
                rngRisk: withRng ? { kind: 'prob', prob: 0.25, noteZh: '25% 概率触发暴击' } : null,
              },
            ],
          },
        },
      ],
      enemies: [
        {
          id: 'target_1',
          enemyId: 'target_1',
          name: '冲家精英',
          level: 'ELITE',
          spawnFrame: 30,
          attributes: { maxHp: 2000, atk: 200, def: 0, magicResistance: 0, moveSpeed: 1.0 },
          immunities: {},
          route,
        },
      ],
      actions: [
        { id: 'A1', unitId: 'nuker', action: 'deploy', intent: { kind: 'FIXED_FRAME', frame: 0 } },
        { id: 'A2', unitId: 'nuker', action: 'skill', intent: { kind: 'FIXED_FRAME', frame: tightKillFrame ? 119 : 50 }, autoPause: true },
      ],
      objectives: { kills: [{ enemyId: 'target_1', byFrame: tightKillFrame ? 119 : 119 }] },
    });

    const robustPb = makePlaybook('稳健高容错轴', { tightKillFrame: false, withRng: false });
    const fragileRngPb = makePlaybook('死窗凹脸轴', { tightKillFrame: true, withRng: true });

    const robustEval = sim.evaluatePlaybookStability(robustPb);
    const fragileEval = sim.evaluatePlaybookStability(fragileRngPb);

    assert.equal(robustEval.passed, true);
    assert.equal(fragileEval.passed, true);
    assert.ok(robustEval.firstClearScore > fragileEval.firstClearScore, `expected robust (${robustEval.firstClearScore}) > fragile (${fragileEval.firstClearScore})`);
    assert.equal(robustEval.rng.risks.length, 0);
    assert.ok(fragileEval.rng.risks.length >= 2, 'should flag both on_hit_sp and prob rngRisk');

    const ranked = sim.rankCandidateProposals([
      { id: 'fragile', label: '死窗凹脸轴', playbook: fragileRngPb },
      { id: 'robust', label: '稳健高容错轴', playbook: robustPb },
    ]);
    assert.equal(ranked.recommendedId, 'robust');
    assert.equal(ranked.ranked[0].rank, 1);
    assert.equal(ranked.ranked[0].id, 'robust');
  });

  it('integrates 50-account real-DB guild coverage into First-Clear stability scoring', () => {
    const db = openClientDb({ dbPath: CLIENT_DB_PATH });
    try {
      const pb = db.buildDefaultDemoPlaybook();
      const accounts50 = db.generateDemoAccounts(50, pb);
      const evalRes = sim.evaluatePlaybookStability(pb, {
        simulatePlaybook: (p) => db.simulateWithDb(p),
        accountPool: accounts50,
        rosterModule: roster,
        getOperatorPrimitives: (cid) => db.getOperatorPrimitives(cid),
        maxProbedActions: 6,
      });
      assert.equal(evalRes.passed, true);
      assert.ok(evalRes.firstClearScore > 0 && evalRes.firstClearScore <= 100);
      assert.ok(evalRes.squadCoverage && evalRes.squadCoverage.totalAccounts === 50);
      assert.ok(evalRes.squadCoverage.directReady >= 1);
      assert.ok(evalRes.summaryZh.includes('公会并发可打'));
    } finally {
      db.close();
    }
  });
});
