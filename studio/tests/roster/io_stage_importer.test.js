'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { parseLevelJson, parseCrisisV2Table, createManualRuneSpec } = require(path.join(__dirname, '..', '..', 'src', 'io'));

function rawLevel(options) {
  return {
    options,
    levelId: 'Obt/Crisis/v2/level_crisis_v2_05-01',
    mapId: 'level_crisis_v2_05-01',
    mapData: {
      map: [[0, 1, 1], [0, 2, 1]],
      tiles: [
        { tileKey: 'tile_start', heightType: 0, buildableType: 0, passableMask: 3, blackboard: null, effects: null },
        { tileKey: 'tile_road', heightType: 0, buildableType: 1, passableMask: 3, blackboard: null, effects: null },
        { tileKey: 'tile_end', heightType: 0, buildableType: 0, passableMask: 3, blackboard: [{ key: 'x', value: 1 }], effects: null },
      ],
      blockEdges: null, tags: null, effects: null, layerRects: null,
    },
    runes: [{ difficultyMask: 'ALL', key: 'global_cost_recovery', professionMask: 'ALL', buildableMask: 'ALL', blackboard: [{ key: 'scale', value: 0.5, valueStr: null }] }],
    routes: [
      { motionMode: 0, startPosition: { row: 0, col: 0 }, endPosition: { row: 1, col: 1 }, checkpoints: [{ type: 0, time: 0, position: { row: 1, col: 0 } }] },
    ],
    enemyDbRefs: [
      { useDb: true, id: 'enemy_1007_slime', level: 0, overwrittenData: null },
      { useDb: true, id: 'enemy_1002_nsabr', level: 1, overwrittenData: { attributes: { atk: { m_defined: true, m_value: 500 } } } },
    ],
    waves: [
      { preDelay: 0, postDelay: 0, maxTimeWaitingForNextWave: -1, fragments: [
        { preDelay: 1, actions: [
          { actionType: 0, key: 'enemy_1007_slime', count: 3, preDelay: 2, interval: 1.5, routeIndex: 0 },
          { actionType: 0, key: 'enemy_1002_nsabr', count: 1, preDelay: 10, interval: 0, routeIndex: 0 },
        ] },
        { preDelay: 5, actions: [{ actionType: 0, key: 'enemy_9999_ghost', count: 1, preDelay: 0, interval: 0, routeIndex: 3 }] },
      ] },
    ],
  };
}

test('parseLevelJson reads explicit moveMultiplier and core options', () => {
  const opts = { characterLimit: 8, maxLifePoint: 1, initialCost: 10, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.75, steeringEnabled: true };
  const lvl = parseLevelJson(JSON.stringify(rawLevel(opts)), { levelId: 'crisis_v2_05-01' });
  assert.strictEqual(lvl.levelId, 'crisis_v2_05-01');
  assert.strictEqual(lvl.options.moveMultiplier, 0.75);
  assert.strictEqual(lvl.options.moveMultiplierSource, 'level');
  assert.strictEqual(lvl.options.characterLimit, 8);
  assert.strictEqual(lvl.options.maxLifePoint, 1);
  assert.strictEqual(lvl.options.initialCost, 10);
  assert.strictEqual(lvl.options.maxCost, 99);
  assert.strictEqual(lvl.options.costIncreaseTime, 1);
  assert.strictEqual(lvl.options.steeringEnabled, true);
  assert.strictEqual(lvl.mapData.width, 3);
  assert.strictEqual(lvl.mapData.height, 2);
  assert.strictEqual(lvl.mapData.tiles.length, 3);
  assert.deepStrictEqual(lvl.mapData.map, [[0, 1, 1], [0, 2, 1]]);
  assert.strictEqual(lvl.routes.length, 1);
  assert.deepStrictEqual(lvl.enemyDbRefs[1], { id: 'enemy_1002_nsabr', level: 1, useDb: true, overwrittenData: { attributes: { atk: { m_defined: true, m_value: 500 } } } });
  assert.strictEqual(lvl.waves.length, 1);
  assert.strictEqual(lvl.waves[0].actions.length, 3);
  const a = lvl.waves[0].actions[0];
  assert.strictEqual(a.key, 'enemy_1007_slime');
  assert.strictEqual(a.count, 3);
  assert.strictEqual(a.preDelay, 2);
  assert.strictEqual(a.interval, 1.5);
  assert.strictEqual(a.routeIndex, 0);
  assert.strictEqual(a.fragmentIndex, 0);
  assert.strictEqual(lvl.waves[0].actions[2].fragmentIndex, 1);
  assert.strictEqual(lvl.spawnActions.length, 3);
  assert.strictEqual(lvl.runes[0].key, 'global_cost_recovery');
  assert.deepStrictEqual(lvl.runes[0].blackboard, [{ key: 'scale', value: 0.5 }]);
  const codes = lvl.warnings.map((w) => w.code);
  assert.ok(codes.includes('ROUTE_INDEX_OOB'));
  assert.ok(codes.includes('ENEMY_REF_MISSING'));
  assert.ok(!codes.includes('MOVE_MULTIPLIER_DEFAULTED'));
});

test('parseLevelJson defaults moveMultiplier to 0.5 when missing', () => {
  const lvl = parseLevelJson(rawLevel({ characterLimit: 8, maxLifePoint: 3, initialCost: 10, maxCost: 99, costIncreaseTime: 1 }));
  assert.strictEqual(lvl.options.moveMultiplier, 0.5);
  assert.strictEqual(lvl.options.moveMultiplierSource, 'default');
  assert.ok(lvl.warnings.some((w) => w.code === 'MOVE_MULTIPLIER_DEFAULTED'));
  assert.strictEqual(lvl.levelId, 'Obt/Crisis/v2/level_crisis_v2_05-01');
  // no options at all
  const bare = parseLevelJson({ mapData: { map: [] } });
  assert.strictEqual(bare.options.moveMultiplier, 0.5);
  assert.strictEqual(bare.options.characterLimit, null);
});

test('parseLevelJson throws on invalid JSON', () => {
  assert.throws(() => parseLevelJson('{oops'), (e) => e.code === 'INVALID_JSON');
});

test('parseCrisisV2Table: seasonInfoDataMap + mapDetailDataMap(runeDataMap/nodeDataMap)', () => {
  const raw = {
    seasonInfoDataMap: {
      crisis_v2_season_5_1: {
        seasonId: 'crisis_v2_season_5_1', name: '危机合约 #5', startTs: 1, endTs: 2,
        mapStageDataMap: { 'crisis_v2_05-01': { stageId: 'crisis_v2_05-01', mapId: 'map1' } },
      },
    },
    mapDetailDataMap: {
      'crisis_v2_05-01': {
        mapId: 'map1',
        runeDataMap: {
          rune_a1: { runeId: 'rune_a1', score: 1, packedRune: { id: 'rune_a1', points: 1, mutexGroupKey: 'atk', description: '敌人攻击+20%', runes: [{ key: 'enemy_attribute_mul', blackboard: [{ key: 'atk', value: 0.2 }] }] } },
          rune_a2: { runeId: 'rune_a2', score: 2, packedRune: { id: 'rune_a2', points: 2, mutexGroupKey: 'atk', runes: [{ key: 'enemy_attribute_mul', blackboard: [{ key: 'atk', value: 0.4 }] }] } },
          rune_b1: { runeId: 'rune_b1', score: 3, packedRune: { id: 'rune_b1', points: 3, runes: [{ key: 'global_lifepoint', blackboard: [{ key: 'value', value: -1 }] }] } },
        },
        nodeDataMap: { node_1: { nodeId: 'node_1', runeId: 'rune_b1', nodeType: 'NORMAL' } },
      },
    },
  };
  const t = parseCrisisV2Table(JSON.stringify(raw));
  assert.strictEqual(t.seasons.length, 1);
  assert.strictEqual(t.seasons[0].seasonId, 'crisis_v2_season_5_1');
  assert.strictEqual(t.seasons[0].name, '危机合约 #5');
  assert.strictEqual(t.runeTrees.length, 1);
  const tree = t.runeTrees[0];
  assert.strictEqual(tree.seasonId, 'crisis_v2_season_5_1');
  assert.strictEqual(tree.stageId, 'crisis_v2_05-01');
  const a1 = tree.runes.find((r) => r.runeId === 'rune_a1');
  assert.strictEqual(a1.key, 'enemy_attribute_mul');
  assert.strictEqual(a1.score, 1);
  assert.strictEqual(a1.mutexGroupKey, 'atk');
  assert.deepStrictEqual(a1.blackboard, [{ key: 'atk', value: 0.2 }]);
  assert.strictEqual(a1.description, '敌人攻击+20%');
  assert.strictEqual(tree.runes.find((r) => r.runeId === 'rune_b1').nodeType, 'NORMAL');
  assert.deepStrictEqual(t.mutexGroups, { atk: ['rune_a1', 'rune_a2'] });
  assert.strictEqual(t.scores.byRune.rune_b1, 3);
  assert.deepStrictEqual(t.scores.byStage['crisis_v2_05-01'], { seasonId: 'crisis_v2_season_5_1', runeCount: 3, totalScore: 6, maxSelectableScore: 5 });
});

test('parseCrisisV2Table: tolerant of array seasons + runeTrees/nodes shape', () => {
  const raw = {
    seasons: [{ id: 's6', seasonName: '合约 #6' }],
    runeTrees: [{ seasonId: 's6', stageId: 'stage6', nodes: [
      { id: 'n1', key: 'enemy_hp', points: 2, mutualExclusionGroup: 'hp', blackboard: { hp: 0.3 } },
      { id: 'n2', key: 'enemy_hp', points: 4, mutualExclusionGroup: 'hp', blackboard: { hp: 0.6 } },
    ] }],
  };
  const t = parseCrisisV2Table(raw);
  assert.strictEqual(t.seasons[0].seasonId, 's6');
  assert.strictEqual(t.seasons[0].name, '合约 #6');
  assert.strictEqual(t.runeTrees[0].stageId, 'stage6');
  assert.deepStrictEqual(t.runeTrees[0].runes.map((r) => [r.runeId, r.key, r.score, r.mutexGroupKey]), [['n1', 'enemy_hp', 2, 'hp'], ['n2', 'enemy_hp', 4, 'hp']]);
  assert.deepStrictEqual(t.runeTrees[0].runes[1].blackboard, [{ key: 'hp', value: 0.6 }]);
  assert.deepStrictEqual(t.mutexGroups, { hp: ['n1', 'n2'] });
  assert.strictEqual(t.scores.byStage.stage6.maxSelectableScore, 4);
  // unknown shape -> warnings, not crash
  const empty = parseCrisisV2Table({ foo: 1 });
  assert.ok(empty.warnings.some((w) => w.code === 'NO_RUNE_TREES'));
});

test('createManualRuneSpec validates key/score for day-1 entry', () => {
  const r = createManualRuneSpec({ key: 'enemy_attribute_mul', score: 3, blackboard: { atk: 0.5, def: '0.2' }, mutexGroupKey: 'atk', description: '临时手录' });
  assert.strictEqual(r.key, 'enemy_attribute_mul');
  assert.strictEqual(r.score, 3);
  assert.strictEqual(r.runeId, 'manual_enemy_attribute_mul_3');
  assert.strictEqual(r.mutexGroupKey, 'atk');
  assert.strictEqual(r.source, 'manual');
  assert.deepStrictEqual(r.blackboard, [{ key: 'atk', value: 0.5 }, { key: 'def', value: 0.2 }]);
  assert.strictEqual(createManualRuneSpec({ runeId: 'r#5', key: 'k', score: '2' }).score, 2);
  assert.throws(() => createManualRuneSpec({ score: 1 }), (e) => e.code === 'INVALID_RUNE_SPEC' && e.errors[0].code === 'RUNE_KEY_REQUIRED');
  assert.throws(() => createManualRuneSpec({ key: '1bad key', score: 1 }), (e) => e.errors.some((x) => x.code === 'RUNE_KEY_INVALID'));
  assert.throws(() => createManualRuneSpec({ key: 'k', score: 1.5 }), (e) => e.errors.some((x) => x.code === 'RUNE_SCORE_INVALID'));
  assert.throws(() => createManualRuneSpec({ key: 'k', score: -1 }), (e) => e.errors.some((x) => x.code === 'RUNE_SCORE_INVALID'));
  assert.throws(() => createManualRuneSpec({ key: 'k', score: 1, blackboard: 'x' }), (e) => e.errors.some((x) => x.code === 'RUNE_BLACKBOARD_INVALID'));
});
