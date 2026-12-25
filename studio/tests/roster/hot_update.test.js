'use strict';
/**
 * Hot-update overlay & delta `.akpack` integration tests (Electron 35 + node:sqlite):
 *  1. Hot-updated operators (`customOperators` + `operatorPresets`) merged into
 *     listOperators, getOperatorBundle, searchEntities, resolveOperatorStats,
 *     alias resolution, and forward simulation + downgrade prober / roster matcher.
 *  2. Incremental enemies (`.akpack` `enemies` + raw `enemy_database.json` slice)
 *     merged into getEnemy, level_*.json stage enrichment (with rangeRadius/immunities),
 *     and searchEntities.
 *  3. Offline `.webp` icon hot-update priority (`userdata/assets/` > `resources/` > SVG),
 *     plus `.akpack` asset security checks (WebP magic, size limit, traversal, privacy).
 *  4. Base `akmujica_client.db` priority loading (`userdata/akmujica_client.db`) and
 *     hot-replacement validation gate (SQLite header, required tables, privacy scan).
 *  5. End-to-end Python `pipelines.export_akpack_delta` -> Electron `io.parseAkpack`
 *     -> `unpackAkpackAssets` -> `handleMujicaAssetRequest` round-trip on real DB.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

process.env.MUJICA_NO_AUTOSTART = '1';

const studioRoot = path.resolve(__dirname, '..', '..');
const repoRoot = path.resolve(studioRoot, '..');
const realDbPath = path.join(studioRoot, 'resources', 'akmujica_client.db');

const { openClientDb, resolveDbPath } = require(path.join(studioRoot, 'src', 'db', 'client_db.js'));
const io = require(path.join(studioRoot, 'src', 'io'));
const sim = require(path.join(studioRoot, 'src', 'sim'));
const roster = require(path.join(studioRoot, 'src', 'roster'));
const mainExports = require(path.join(studioRoot, 'src', 'main.cjs'));

// Minimal valid WebP RIFF/VP8L payload
const SAMPLE_WEBP_A = Buffer.from('5249464618000000574542505650384c0c0000002f00000000071011118888fe', 'hex');
const SAMPLE_WEBP_B = Buffer.from('5249464618000000574542505650384c0c0000002f00000000071011119999fe', 'hex');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleCustomOperator() {
  return {
    charId: 'char_4999_starfall',
    nameZh: '星陨',
    nameEn: 'Starfall',
    appellation: 'Starfall',
    profession: 'SNIPER',
    subProfessionId: 'deadeye',
    rarity: 6,
    position: 'RANGED',
    tags: ['输出', '热更干员'],
    factions: { nationId: 'rhodes', groupId: null, teamId: null },
    potentialRanks: [
      { type: 'BUFF', buff: { attributes: { attributeModifiers: [{ attributeType: 'COST', value: -1 }] } } },
      { type: 'BUFF', buff: { attributes: { attributeModifiers: [{ attributeType: 'ATK', value: 30 }] } } },
    ],
    favorKeyFrames: [
      { level: 0, data: {} },
      { level: 50, data: { atk: 80, maxHp: 120 } },
    ],
    phases: [
      {
        phaseIndex: 2,
        maxLevel: 90,
        rangeId: '3-1',
        attributesKeyFrames: [
          { level: 1, data: { maxHp: 1300, atk: 820, def: 140, magicResistance: 0, cost: 22, blockCnt: 1, baseAttackTime: 2.7, attackSpeed: 100, respawnTime: 70 } },
          { level: 90, data: { maxHp: 1680, atk: 1150, def: 180, magicResistance: 0, cost: 22, blockCnt: 1, baseAttackTime: 2.7, attackSpeed: 100, respawnTime: 70 } },
        ],
      },
    ],
    skills: [
      {
        skillId: 'skchr_starfall_3',
        skillIndex: 3,
        nameZh: '星轨裁决',
        spType: 'INCREASE_WITH_TIME',
        skillType: 'MANUAL',
        rangeId: '3-1',
        levels: Array.from({ length: 10 }, () => ({
          name: '星轨裁决',
          duration: 25,
          spData: { spType: 'INCREASE_WITH_TIME', spCost: 40, initSp: 20, maxChargeTime: 1 },
          blackboard: [{ key: 'atk', value: 2.2 }],
        })),
      },
    ],
    talents: [],
    allModules: [],
    aliases: [{ alias: '星星', aliasType: 'slang' }],
  };
}

test('hot-update operator overlay merges into list, bundle, search, stats, alias and simulation', () => {
  const db = openClientDb({ dbPath: realDbPath });
  try {
    const baseOps = db.listOperators({});
    assert.ok(baseOps.length >= 470);
    assert.strictEqual(db.getOperatorBundle('char_4999_starfall'), null);

    const customOp = io.normalizeCustomOperatorRecord(makeSampleCustomOperator(), 'akpack');
    const customOpsMap = { [customOp.charId]: customOp };

    // Also test preset-only operator synthesis (no full customOperators entry)
    const presetOnlyCard = {
      schemaVersion: 1,
      presetId: 'char_4998_nova',
      charId: 'char_4998_nova',
      nameZh: '新星测试',
      profession: 'CASTER',
      subProfessionId: 'corecaster',
      rarity: 6,
      position: 'RANGED',
      base: { maxHp: 1500, atk: 700, def: 120, magicResistance: 20, cost: 20, blockCnt: 1, baseAttackTime: 1.6, respawnTime: 70 },
      trustBonus: { atk: 70 },
      potentials: [{ potential: 2, cost: -1 }],
      combat: { rangeTiles: 3, damageType: 'ARTS', windupFrames: 10 },
      defaultSkillIndex: 3,
      skills: {
        3: { skillId: 'skchr_nova_3', name: '新星爆发', spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL', spInit: 15, spCost: 35, durationSec: 20, maxChargeTime: 1, blackboard: { atk: 1.5 }, mods: { atkPct: 1.5 }, effects: [] },
      },
    };
    const presetCards = [presetOnlyCard];

    // 1. listOperators overlay + filter
    const merged = io.mergeOperatorsList(baseOps, customOpsMap, presetCards, {});
    assert.strictEqual(merged.length, baseOps.length + 2);
    assert.ok(merged.some((o) => o.charId === 'char_4999_starfall' && o.nameZh === '星陨'));
    assert.ok(merged.some((o) => o.charId === 'char_4998_nova' && o.nameZh === '新星测试'));
    const filtered = io.mergeOperatorsList(baseOps, customOpsMap, presetCards, { profession: 'SNIPER', query: '星陨' });
    assert.deepStrictEqual(filtered.map((o) => o.charId), ['char_4999_starfall']);

    // 2. getOperatorBundle + resolveOperatorStats
    const bundle = io.resolveOperatorBundleWithOverlay('char_4999_starfall', db, customOpsMap, () => null);
    assert.ok(bundle);
    assert.strictEqual(bundle.operator.nameZh, '星陨');
    assert.strictEqual(bundle.skills[0].skillId, 'skchr_starfall_3');

    const stats = io.resolveOperatorStatsWithOverlay('char_4999_starfall', { elite: 2, level: 90, potential: 3, trust: 100, skillIndex: 3, skillLevel: 10 }, db, customOpsMap, () => null);
    assert.strictEqual(stats.atk, 1150 + 80 + 30);
    assert.strictEqual(stats.cost, 21); // 22 - 1 from Pot 2
    assert.strictEqual(stats.spCost, 40);
    assert.strictEqual(stats.spInit, 20);

    // Preset-only bundle synthesis
    const novaBundle = io.resolveOperatorBundleWithOverlay('char_4998_nova', db, customOpsMap, (id) => (id === 'char_4998_nova' ? presetOnlyCard : null));
    assert.ok(novaBundle && novaBundle.phases.length === 3 && novaBundle.skills[0].skillId === 'skchr_nova_3');

    // 3. searchEntities & alias resolution (incl. slang alias '星星')
    const searchBySlang = io.searchEntitiesWithOverlay('星星', { limit: 10 }, { clientDb: db, customOpsMap, presetCards, customEnemiesMap: {}, customStagesMap: {} });
    assert.strictEqual(searchBySlang.results[0].entityId, 'char_4999_starfall');
    assert.strictEqual(io.resolveAliasWithOverlay('星星', db, customOpsMap, presetCards), 'char_4999_starfall');
    assert.strictEqual(io.resolveAliasWithOverlay('新星测试', db, customOpsMap, presetCards), 'char_4998_nova');

    // 4. Simulation + roster matching using the brand-new hot-updated operator + enemy
    const customEnemy = io.normalizeEnemyRecord({
      enemyId: 'enemy_9999_abyss_boss',
      nameZh: '深渊咏者',
      enemyLevel: 'BOSS',
      immunities: { sleep: true },
      levelsStats: [{ level: 0, rangeRadius: 3.2, applyWay: 'RANGED', attributes: { maxHp: 3000, atk: 500, def: 100, magicResistance: 10, moveSpeed: 0.6 } }],
    });
    const customEnemiesMap = { [customEnemy.enemyId]: customEnemy };

    const pb = {
      name: '热更新干员测试轴',
      stage: { options: { initialCost: 30, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.5 }, runes: [] },
      operators: [
        {
          unitId: 'starfall',
          charId: 'char_4999_starfall',
          role: 'main_dps',
          skillIndex: 3,
          rangeTiles: 4,
          tile: [3, 2],
          build: { elite: 2, level: 90, potential: 3, trust: 100, skillIndex: 3, skillLevel: 10 },
        },
      ],
      enemies: [
        {
          id: 'boss_1',
          enemyId: 'enemy_9999_abyss_boss',
          spawnFrame: 30,
          route: {
            motionMode: 'WALK',
            startPosition: { col: 8, row: 2 },
            checkpoints: [{ type: 'MOVE', position: { col: 3, row: 2 }, time: 0 }],
            endPosition: { col: 0, row: 2 },
          },
        },
      ],
      actions: [
        { id: 'd1', unitId: 'starfall', action: 'deploy', tile: [3, 2], intent: { kind: 'ASAP_ON_DP', minFrame: 0 } },
        { id: 's1', unitId: 'starfall', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP' } },
      ],
    };

    const simRes = db.simulateWithDb(pb, {
      resolveOperatorStats: (cid, b) => io.resolveOperatorStatsWithOverlay(cid, b, db, customOpsMap, () => null),
      getEnemy: (eid) => io.resolveEnemyWithOverlay(eid, db, customEnemiesMap),
    });
    assert.strictEqual(simRes.passed, true, JSON.stringify(simRes.failures || simRes));

    // Test importing a Skland account AND a MAA account referencing the hot-updated operator by slang alias '星星'
    const sklandPayload = {
      code: 0,
      message: 'OK',
      data: {
        status: { uid: '888001', name: '抽到新干员的号', level: 120 },
        chars: [
          {
            charId: 'char_4999_starfall',
            level: 90,
            evolvePhase: 2,
            potentialRank: 2, // Pot 3
            mainSkillLvl: 7,
            skills: [
              { id: 'skchr_starfall_1', specializeLevel: 0 },
              { id: 'skchr_starfall_2', specializeLevel: 0 },
              { id: 'skchr_starfall_3', specializeLevel: 3 },
            ],
            equip: [],
            favorPercent: 100,
          },
        ],
        charInfoMap: {},
      },
    };
    const maaPayload = [
      { name: '星星', own: true, elite: 2, level: 90, potential: 3, rarity: 6 },
    ];
    const imp1 = roster.importAccounts(sklandPayload, {
      aliasResolver: (name) => io.resolveAliasWithOverlay(name, db, customOpsMap, presetCards),
    });
    const imp2 = roster.importAccounts(maaPayload, {
      names: ['MAA新干员号'],
      aliasResolver: (name) => io.resolveAliasWithOverlay(name, db, customOpsMap, presetCards),
    });
    assert.strictEqual(imp1.accounts.length, 1);
    assert.strictEqual(imp2.accounts.length, 1);
    assert.ok(imp2.accounts[0].operators && imp2.accounts[0].operators.char_4999_starfall, 'MAA alias "星星" should resolve to char_4999_starfall');

    const matchRes = roster.matchGuildRoster(pb, [...imp1.accounts, ...imp2.accounts], {
      simulatePlaybook: (p, o) => db.simulateWithDb(p, Object.assign({}, o, {
        resolveOperatorStats: (cid, b) => io.resolveOperatorStatsWithOverlay(cid, b, db, customOpsMap, () => null),
        getEnemy: (eid) => io.resolveEnemyWithOverlay(eid, db, customEnemiesMap),
      })),
    });
    assert.strictEqual(matchRes.results.length, 2);
    assert.strictEqual(matchRes.results[0].tier, 'DIRECT_READY');
  } finally {
    db.close();
  }
});

test('enemy_database.json incremental slice enriches level_*.json & stage bundles with rangeRadius and immunities', () => {
  const db = openClientDb({ dbPath: realDbPath });
  try {
    const rawSlice = {
      enemies: [
        {
          Key: 'enemy_9998_prism_caster',
          Value: [
            {
              level: 0,
              enemyData: {
                name: { m_defined: true, m_value: '棱镜术师首领' },
                levelType: { m_defined: true, m_value: 'BOSS' },
                applyWay: { m_defined: true, m_value: 'RANGED' },
                motion: { m_defined: true, m_value: 'WALK' },
                rangeRadius: { m_defined: true, m_value: 3.5 },
                attributes: {
                  maxHp: { m_defined: true, m_value: 85000 },
                  atk: { m_defined: true, m_value: 1100 },
                  def: { m_defined: true, m_value: 450 },
                  magicResistance: { m_defined: true, m_value: 60 },
                  moveSpeed: { m_defined: true, m_value: 0.7 },
                  stunImmune: { m_defined: true, m_value: true },
                  teleportImmune: { m_defined: true, m_value: true },
                },
              },
            },
          ],
        },
      ],
    };

    assert.strictEqual(io.isEnemyDatabaseSlice(rawSlice), true);
    const parsed = io.parseEnemyDatabaseSlice(rawSlice, 'imported_enemies');
    assert.strictEqual(parsed.enemies.length, 1);
    const boss = parsed.enemies[0];
    assert.strictEqual(boss.enemyId, 'enemy_9998_prism_caster');
    assert.strictEqual(boss.nameZh, '棱镜术师首领');
    assert.strictEqual(boss.enemyLevel, 'BOSS');
    assert.strictEqual(boss.levelsStats[0].rangeRadius, 3.5);
    assert.strictEqual(boss.levelsStats[0].applyWay, 'RANGED');
    assert.strictEqual(boss.immunities.teleport, true);
    assert.strictEqual(boss.immunities.stun, true);

    const customEnemiesMap = { [boss.enemyId]: boss };
    const stageBundle = mainExports.normalizeCustomStageToBundle(
      io.parseLevelJson({
        levelId: 'level_crisis_v2_99-02',
        options: { moveMultiplier: 0.5 },
        mapData: { width: 3, height: 2, map: [[0, 1, 2], [0, 1, 2]], tiles: [{ tileKey: 'tile_start' }, { tileKey: 'tile_road', buildableType: 'MELEE' }, { tileKey: 'tile_end' }] },
        routes: [],
        waves: [],
        enemyDbRefs: [
          { id: 'enemy_9998_prism_caster', level: 0, useDb: true, overwrittenData: { attributes: { maxHp: { m_defined: true, m_value: 120000 } } } },
        ],
      }),
      'imported_level'
    );

    const enriched = io.enrichStageBundleWithOverlayEnemies(stageBundle, db, customEnemiesMap);
    assert.strictEqual(enriched.enemies.length, 1);
    assert.strictEqual(enriched.enemies[0].nameZh, '棱镜术师首领');
    assert.strictEqual(enriched.enemies[0].attributes.maxHp, 120000);
    assert.strictEqual(enriched.enemies[0].levelsStats[0].rangeRadius, 3.5);
    assert.strictEqual(enriched.enemies[0].immunities.teleport, true);

    const searchRes = io.searchEntitiesWithOverlay('棱镜术师', { limit: 10 }, {
      clientDb: db,
      customOpsMap: {},
      presetCards: [],
      customEnemiesMap,
      customStagesMap: { [enriched.stage.stageId]: enriched },
    });
    assert.strictEqual(searchRes.results[0].entityType, 'enemy');
    assert.strictEqual(searchRes.results[0].entityId, 'enemy_9998_prism_caster');
  } finally {
    db.close();
  }
});

test('akpack assets validation + userdata/assets priority fallback over bundled resources', async () => {
  const tmp = makeTempDir('mujica-assets-');
  try {
    const bundledDirs = {
      avatars: path.join(tmp, 'bundled', 'avatars'),
      skills: path.join(tmp, 'bundled', 'skills'),
      enemies: path.join(tmp, 'bundled', 'enemies'),
    };
    for (const d of Object.values(bundledDirs)) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(bundledDirs.avatars, 'char_002_amiya.webp'), SAMPLE_WEBP_A);

    const userdataDir = path.join(tmp, 'userdata');
    const overlayDirs = io.resolveOverlayAssetDirs(userdataDir);

    // 1. Valid .akpack with new icons + override icon
    const buf = io.createAkpack({
      meta: { title: 'icon test' },
      assets: {
        avatars: {
          char_002_amiya: SAMPLE_WEBP_B.toString('base64'),
          char_4999_starfall: SAMPLE_WEBP_A.toString('base64'),
        },
        skills: { skchr_starfall_3: SAMPLE_WEBP_A.toString('base64') },
        enemies: { enemy_9999_abyss_boss: SAMPLE_WEBP_B.toString('base64') },
      },
    }, { gzip: true });

    const { pack, warnings } = io.parseAkpack(buf, { withReport: true });
    assert.strictEqual(warnings.length, 0);

    const unpacked = io.unpackAkpackAssets(pack.assets, userdataDir);
    assert.deepStrictEqual(unpacked.written, { avatars: 2, skills: 1, enemies: 1 });
    assert.strictEqual(unpacked.errors.length, 0);

    // 2. Overlay overrides bundled avatar (serves SAMPLE_WEBP_B, X-Mujica-Asset-Source: overlay)
    const rOverride = mainExports.handleMujicaAssetRequest('mujica-asset://avatars/char_002_amiya.webp', bundledDirs, overlayDirs);
    assert.strictEqual(rOverride.status, 200);
    assert.strictEqual(rOverride.headers.get('X-Mujica-Asset-Source'), 'overlay');
    assert.deepStrictEqual(Buffer.from(await rOverride.arrayBuffer()), SAMPLE_WEBP_B);

    // 3. Brand-new skill & enemy icons served from overlay
    const rSkill = mainExports.handleMujicaAssetRequest('mujica-asset://skills/skchr_starfall_3.webp?v=2', bundledDirs, overlayDirs);
    assert.strictEqual(rSkill.status, 200);
    assert.strictEqual(rSkill.headers.get('Content-Type'), 'image/webp');
    assert.strictEqual(rSkill.headers.get('X-Mujica-Asset-Source'), 'overlay');

    // 4. Fallback to bundled resources when not in overlay
    fs.writeFileSync(path.join(bundledDirs.avatars, 'char_1035_wisdel.webp'), SAMPLE_WEBP_A);
    const rBundled = mainExports.handleMujicaAssetRequest('mujica-asset://avatars/char_1035_wisdel.webp', bundledDirs, overlayDirs);
    assert.strictEqual(rBundled.status, 200);
    assert.strictEqual(rBundled.headers.get('X-Mujica-Asset-Source'), 'bundled');

    // 5. Fallback to crisp SVG placeholder when missing in both
    const rMissing = mainExports.handleMujicaAssetRequest('mujica-asset://avatars/char_0000_missing.webp', bundledDirs, overlayDirs);
    assert.strictEqual(rMissing.status, 200);
    assert.match(rMissing.headers.get('Content-Type'), /image\/svg\+xml/);

    // 6. Security rejections in createAkpack / parseAkpack
    assert.throws(
      () => io.createAkpack({ assets: { avatars: { bad_webp: Buffer.from('NOTWEBP123456').toString('base64') } } }),
      (e) => e.code === 'INVALID_WEBP'
    );
    assert.throws(
      () => io.createAkpack({ assets: { avatars: { '../escape': SAMPLE_WEBP_A.toString('base64') } } }),
      (e) => e.code === 'INVALID_ASSET_KEY'
    );
    const hugeWebp = Buffer.concat([SAMPLE_WEBP_A, Buffer.alloc(io.MAX_ASSET_ICON_BYTES + 16)]);
    assert.throws(
      () => io.createAkpack({ assets: { avatars: { char_huge: hugeWebp.toString('base64') } } }),
      (e) => e.code === 'ASSET_TOO_LARGE'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('userdata/akmujica_client.db priority loading and hot-replace validation + privacy gate', () => {
  const tmp = makeTempDir('mujica-db-hot-');
  try {
    // 1. Validate real client DB passes cleanly
    const okCheck = io.validateClientDbFile(realDbPath);
    assert.strictEqual(okCheck.ok, true, okCheck.error);
    assert.ok(okCheck.counts.operators >= 470);

    // 2. Reject non-SQLite file
    const garbagePath = path.join(tmp, 'garbage.db');
    fs.writeFileSync(garbagePath, 'definitely not sqlite');
    const badCheck = io.validateClientDbFile(garbagePath);
    assert.strictEqual(badCheck.ok, false);
    assert.strictEqual(badCheck.code, 'INVALID_SQLITE');

    // 3. Reject SQLite missing required schema tables
    const incompletePath = path.join(tmp, 'incomplete.db');
    const idb = new DatabaseSync(incompletePath);
    idb.exec('CREATE TABLE foo (id INTEGER PRIMARY KEY);');
    idb.close();
    const missCheck = io.validateClientDbFile(incompletePath);
    assert.strictEqual(missCheck.ok, false);
    assert.strictEqual(missCheck.code, 'MISSING_TABLES');

    // 4. Reject SQLite carrying leaked bilibili link
    const dirtyPath = path.join(tmp, 'dirty.db');
    fs.copyFileSync(realDbPath, dirtyPath);
    const ddb = new DatabaseSync(dirtyPath);
    ddb.exec("UPDATE client_meta SET value = 'https://www.bilibili.com/video/BV1xx411c7mD' WHERE key = 'prts_license';");
    ddb.close();
    const privCheck = io.validateClientDbFile(dirtyPath);
    assert.strictEqual(privCheck.ok, false);
    assert.strictEqual(privCheck.code, 'PRIVACY_VIOLATION');

    // 5. resolveDbPath prefers userdata/akmujica_client.db over bundled resources
    const userdataDir = path.join(tmp, 'userdata');
    fs.mkdirSync(userdataDir, { recursive: true });
    const udDb = path.join(userdataDir, 'akmujica_client.db');
    fs.copyFileSync(realDbPath, udDb);
    assert.strictEqual(resolveDbPath({ userdataDir }), path.resolve(udDb));

    const opened = openClientDb({ userdataDir });
    try {
      assert.strictEqual(path.resolve(opened.dbPath), path.resolve(udDb));
      assert.ok(opened.listOperators({}).length >= 470);
    } finally {
      opened.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('end-to-end Python export_akpack_delta -> Electron parseAkpack + asset unpack on real DB', async () => {
  const tmp = makeTempDir('mujica-py2js-');
  try {
    const outPack = path.join(tmp, 'real_delta.akpack');
    const py = childProcess.spawnSync(
      'python',
      [
        '-m', 'pipelines.export_akpack_delta',
        '--new-db', realDbPath,
        '--char-ids', 'char_4056_titi',
        '--stage-ids', 'level_recalrune_02-04',
        '--assets-dir', path.join(studioRoot, 'resources'),
        '--output', outPack,
      ],
      { cwd: repoRoot, encoding: 'utf8' }
    );
    assert.strictEqual(py.status, 0, `python failed: ${py.stderr}`);
    const pySummary = JSON.parse(py.stdout);
    assert.strictEqual(pySummary.privacyGate.status, 'PASS');
    assert.strictEqual(pySummary.counts.customOperators, 1);
    assert.strictEqual(pySummary.counts.stages, 1);
    assert.ok(pySummary.assetCounts.avatars >= 1);

    const { pack, warnings } = io.parseAkpack(fs.readFileSync(outPack), { withReport: true });
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(pack.contentHash, pySummary.contentHash);

    const userdataDir = path.join(tmp, 'userdata');
    const unpacked = io.unpackAkpackAssets(pack.assets, userdataDir);
    assert.strictEqual(unpacked.written.avatars, 1);
    assert.ok(unpacked.written.skills >= 3);
    assert.ok(unpacked.written.enemies >= 1);

    // Serve unpacked icon from empty bundled dir -> proves overlay delivers real WebP!
    const emptyBundled = {
      avatars: path.join(tmp, 'empty', 'avatars'),
      skills: path.join(tmp, 'empty', 'skills'),
      enemies: path.join(tmp, 'empty', 'enemies'),
    };
    const res = mainExports.handleMujicaAssetRequest(
      'mujica-asset://avatars/char_4056_titi.webp',
      emptyBundled,
      io.resolveOverlayAssetDirs(userdataDir)
    );
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('Content-Type'), 'image/webp');
    assert.strictEqual(res.headers.get('X-Mujica-Asset-Source'), 'overlay');
    const served = Buffer.from(await res.arrayBuffer());
    assert.strictEqual(io.isValidWebpBuffer(served), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
