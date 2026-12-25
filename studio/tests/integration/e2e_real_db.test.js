'use strict';
/**
 * End-to-end real-DB integration tests for Mujica CC Studio.
 *
 * Runs against the real 28.9 MB `studio/resources/akmujica_client.db` under BOTH:
 *   - `node --test studio/tests/integration/e2e_real_db.test.js`
 *   - `ELECTRON_RUN_AS_NODE=1 electron.exe --test studio/tests/integration/e2e_real_db.test.js`
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openClientDb, DEFAULT_DEMO_STAGE_ID } = require('../../src/db/client_db');
const sim = require('../../src/sim');
const roster = require('../../src/roster');
const io = require('../../src/io');
const runtime = require('../../src/runtime');
const mainHelpers = require('../../src/main.cjs');

describe('Mujica CC Studio — Real-DB E2E Integration', () => {
  let db;
  let tmpDir;

  before(() => {
    db = openClientDb();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-e2e-'));
  });

  after(() => {
    if (db) db.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. reads all real tables, FTS5/alias search, 75 ranges, 7 crisis seasons, and 33 stages from akmujica_client.db', () => {
    assert.ok(fs.existsSync(db.dbPath), `DB file should exist at native path: ${db.dbPath}`);
    assert.ok(!/^file:/i.test(db.dbPath), 'DB path must be a native OS path, never a file:// URL');

    const meta = db.getClientMeta();
    assert.equal(meta.dbVersion, '80.4.0');
    assert.ok(meta.prtsLicense.includes('CC BY-NC-SA 4.0'));
    assert.equal(meta.counts.operators, 473);
    assert.equal(meta.counts.phases, 1363);
    assert.equal(meta.counts.skills, 958);
    assert.equal(meta.counts.talents, 678);
    assert.equal(meta.counts.modules, 932);
    assert.equal(meta.counts.summons, 77);
    assert.equal(meta.counts.enemies, 2254);
    assert.equal(meta.counts.ranges, 75);
    assert.equal(meta.counts.crisisSeasons, 7);
    assert.equal(meta.counts.crisisRunes, 169);
    assert.equal(meta.counts.stages, 33);
    assert.equal(meta.counts.stageEnemyOverrides, 213);
    assert.equal(meta.counts.mechanics, 2079);
    assert.equal(meta.counts.aliases, 3249);
    assert.equal(meta.counts.ftsRows, 5113);

    // Alias-first + FTS5 search
    const ew = db.searchEntities('EW');
    assert.equal(ew.results[0].entityId, 'char_1035_wisdel', 'EW must rank Wisdel first');
    assert.equal(ew.results[0].matchedAlias, 'EW');

    const uncle = db.searchEntities('叔叔');
    assert.equal(uncle.results[0].entityId, 'char_4064_mlynar', '叔叔 must resolve to Mlynar');

    const tragodia = db.searchEntities('酒神');
    assert.equal(tragodia.results[0].entityId, 'char_1042_phatm2', '酒神 must rank operator Tragodia first');

    const titi = db.searchEntities('缇缇');
    assert.equal(titi.results[0].entityId, 'char_4056_titi');

    const leizi = db.searchEntities('惊蛰');
    assert.ok(leizi.results.some((r) => r.entityId === 'char_1043_leizi2'), '惊蛰 should match 司霆惊蛰');

    const necrosis = db.searchEntities('凋亡损伤');
    assert.ok(
      necrosis.results.some((r) => r.entityId === 'char_4133_logos' || r.entityId === 'char_245_cello'),
      'FTS5 search for 凋亡损伤 should find necrosis operators'
    );

    // 75 range grids
    const allRanges = db.getAllRangeGrids();
    assert.equal(Object.keys(allRanges).length, 75);
    const r01 = db.getRangeGrid('0-1');
    assert.ok(r01 && Array.isArray(r01.grids) && r01.grids.length >= 1);

    // 7 crisis seasons with parsed runes
    const seasons = db.listCrisisSeasons();
    assert.equal(seasons.length, 7);
    const totalRunes = seasons.reduce((sum, s) => sum + s.runes.length, 0);
    assert.equal(totalRunes, 169);

    // 33 stages sorted crisis-first with moveMultiplier
    const stages = db.listStages();
    assert.equal(stages.length, 33);
    assert.equal(stages[0].isCrisis, true);
    assert.ok(stages.every((s) => typeof s.moveMultiplier === 'number' && s.moveMultiplier > 0));

    const demoStage = db.getStageBundle(DEFAULT_DEMO_STAGE_ID);
    assert.ok(demoStage);
    assert.equal(demoStage.moveMultiplier, 0.5);
    assert.ok(demoStage.mapData.width > 0 && demoStage.mapData.height > 0);
    assert.ok(demoStage.routes.length > 0);
    assert.ok(demoStage.waves.length > 0);
    assert.ok(demoStage.enemies.length >= 8);
    assert.ok(demoStage.crisisRunes.length >= 20);

    // Operator list & bulk map
    const opsList = db.listOperators();
    assert.equal(opsList.length, 473);
    const bulk = db.getOperatorRecordsMap(['char_1042_phatm2', 'char_4056_titi']);
    assert.equal(Object.keys(bulk).length, 2);
  });

  it('2. resolves real DB operator stats (Pot 1 vs Pot 6, trust favorKeyFrames, contract modules, overrideTokenKey)', () => {
    const targets = [
      'char_1042_phatm2',
      'char_4056_titi',
      'char_1043_leizi2',
      'char_2025_shu',
      'char_2026_yu',
      'char_222_bpipe',
    ];

    for (const charId of targets) {
      const bundle = db.getOperatorBundle(charId);
      assert.ok(bundle, `bundle should exist for ${charId}`);
      assert.ok(bundle.phases.length >= 3, `${charId} should have E0/E1/E2 phases`);
      assert.ok(bundle.skills.length >= 2, `${charId} should have skills`);
      assert.ok(bundle.favorKeyFrames.length >= 2, `${charId} should have favorKeyFrames`);

      // Verify ORIGINAL and non-contract (ISW-/RA-/SO-) modules are excluded
      const filtered = sim.filterContractModules(bundle.allModules);
      assert.ok(filtered.length >= 1, `${charId} should have at least 1 contract-valid module`);
      for (const m of filtered) {
        const upper = m.typeName.toUpperCase();
        assert.notEqual(upper, 'ORIGINAL');
        assert.ok(!upper.startsWith('ISW-') && !upper.startsWith('RA-') && !upper.startsWith('SO-'));
      }
      assert.equal(bundle.modules.length, filtered.length, 'bundle.modules must be contract-valid only');

      // Pot 1 vs Pot 6 delta (real DP cost reduction of -2 across 6-star pots)
      const modId = filtered[0].equipId;
      const p1Trust0 = sim.resolveOperatorStats(bundle, { elite: 2, level: 90, potential: 1, trust: 0, skillIndex: 2, skillLevel: 10, moduleId: null, moduleLevel: 0 });
      const p1Trust100 = sim.resolveOperatorStats(bundle, { elite: 2, level: 90, potential: 1, trust: 100, skillIndex: 2, skillLevel: 10, moduleId: null, moduleLevel: 0 });
      const p6Mod3 = sim.resolveOperatorStats(bundle, { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 2, skillLevel: 10, moduleId: modId, moduleLevel: 3 });

      assert.equal(p1Trust100.cost - p6Mod3.cost, 2, `${charId} Pot 6 should reduce DP cost by 2 vs Pot 1`);
      assert.ok(
        p1Trust100.atk > p1Trust0.atk || p1Trust100.maxHp > p1Trust0.maxHp || p1Trust100.def > p1Trust0.def,
        `${charId} 100% trust must add favorKeyFrames stats`
      );
      assert.ok(p6Mod3.activeModule && p6Mod3.activeModule.equipId === modId, `${charId} activeModule must resolve`);
      assert.ok(
        p6Mod3.atk >= p1Trust100.atk && p6Mod3.maxHp >= p1Trust100.maxHp,
        `${charId} Pot6+Mod3 stats must be >= Pot1+NoMod`
      );
    }

    // Specific verification: 酒神 (char_1042_phatm2) overrideTokenKey populated on S2 & S3
    const phatm2 = db.getOperatorBundle('char_1042_phatm2');
    const phatm2S2 = sim.resolveOperatorStats(phatm2, { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 2, skillLevel: 10 });
    const phatm2S3 = sim.resolveOperatorStats(phatm2, { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 3, skillLevel: 10 });
    assert.equal(phatm2S2.overrideTokenKey, 'token_10054_phatm2_encdool');
    assert.equal(phatm2S3.overrideTokenKey, 'token_10055_phatm2_mndclv');

    // Verify L3_prts mechanics retain source_url for CC BY-NC-SA 4.0 attribution
    const cello = db.getOperatorBundle('char_245_cello');
    const prtsMechs = cello.mechanics.filter((m) => m.sourceLayer === 'L3_prts');
    assert.ok(prtsMechs.length > 0 && prtsMechs.every((m) => m.sourceUrl && m.sourceUrl.startsWith('https://prts.wiki/')));
  });

  it('3. simulates default real-DB playbook (<5ms), probes dual-layer downgrades, and matches 50 mixed Skland/MAA accounts (<150ms across all 4 tiers)', () => {
    const playbook = db.buildDefaultDemoPlaybook();
    assert.equal(playbook.stageId, DEFAULT_DEMO_STAGE_ID);
    assert.equal(playbook.operators.length, 10);

    // Verify all 6 required tactical intents exist in default playbook
    const intentKinds = new Set(playbook.actions.map((a) => a.intent.kind));
    for (const k of ['ASAP_ON_DP', 'READY_ON_SP', 'READY_ON_CHARGE_K', 'INTERCEPT_AT_TILE', 'CHAIN_AFTER_SPAN', 'RETREAT_AFTER_SKILL']) {
      assert.ok(intentKinds.has(k), `default playbook must include intent ${k}`);
    }

    // Warm up V8 TurboFan JIT, then verify median single-run latency < 5ms
    for (let i = 0; i < 20; i++) db.simulateWithDb(playbook);
    const samples = [];
    let simRes = null;
    for (let i = 0; i < 15; i++) {
      simRes = db.simulateWithDb(playbook);
      samples.push(simRes.elapsedMs);
    }
    samples.sort((a, b) => a - b);
    const medianSimMs = samples[Math.floor(samples.length / 2)];
    assert.equal(simRes.passed, true, `default playbook must pass; violations=${JSON.stringify(simRes.violations)}`);
    assert.equal(simRes.violations.filter((v) => v.severity === 'error').length, 0);
    assert.equal(simRes.immuneConflicts.length, 0);
    assert.equal(simRes.controlGaps.length, 0);
    assert.ok(medianSimMs < 5, `warm simulatePlaybook median should run in <5ms (got ${medianSimMs.toFixed(2)}ms)`);

    // Dual-layer downgrade prober (Layer 1 OAT + Vanguard Pool + Layer 2 Joint Safe Baseline)
    const probe = roster.probeDowngrades(playbook, { simulatePlaybook: db.simulateWithDb });
    assert.equal(probe.baseline.passed, true);
    assert.ok(probe.layer1 && probe.layer1.perOperator && Object.keys(probe.layer1.perOperator).length === 10);
    assert.ok(probe.layer1.vanguardPool && probe.layer1.vanguardPool.vanguards.length === 3);
    assert.equal(probe.layer1.vanguardPool.coupledCollapse, true, 'vanguard pooled DP collapse should be detected');
    assert.ok(probe.layer2 && probe.layer2.jointVerified === true);
    assert.ok(probe.layer2.jointSafeBuilds && Object.keys(probe.layer2.jointSafeBuilds).length === 10);

    // 50-account real-DB roster match (mixed Skland 0..5 + MAA 1..6)
    const demo = db.generateDemoAccounts(50, playbook);
    assert.equal(demo.accounts.length, 50);
    assert.equal(demo.errors.length, 0);
    assert.ok(demo.stats.byFormat.skland > 0 && demo.stats.byFormat.maa > 0);
    // Verify Skland 0..5 -> 1..6 and MAA 1..6 invariant
    for (const acc of demo.accounts) {
      for (const op of Object.values(acc.operators)) {
        assert.ok(op.potential >= 1 && op.potential <= 6, `normalized potential must be 1..6 (got ${op.potential})`);
      }
    }

    // Match 50 accounts with real full-squad simulation (cached-probe path used by Studio + cold path incl. L1 probe)
    const matchCached = roster.matchGuildRoster(playbook, demo.accounts, { simulatePlaybook: db.simulateWithDb, probe });
    assert.equal(matchCached.results.length, 50);
    assert.ok(matchCached.stats.elapsedMs < 150, `50-account real-DB match should finish in <150ms (got ${matchCached.stats.elapsedMs.toFixed(2)}ms)`);

    // Verify all 4 tiers are populated!
    assert.ok(matchCached.tiers.DIRECT_READY.length > 0, 'DIRECT_READY tier must be non-empty');
    assert.ok(matchCached.tiers.NEEDS_VERIFY_MASTERY_MOD.length > 0, 'NEEDS_VERIFY_MASTERY_MOD tier must be non-empty');
    assert.ok(matchCached.tiers.TRAINABLE.length > 0, 'TRAINABLE tier must be non-empty');
    assert.ok(matchCached.tiers.HARD_POT_BLOCKED.length > 0, 'HARD_POT_BLOCKED tier must be non-empty');

    // Also verify cold path (without precomputed probe) produces identical 4-tier partition and fast matchMs
    const matchCold = roster.matchGuildRoster(playbook, demo.accounts, { simulatePlaybook: db.simulateWithDb });
    assert.deepEqual(matchCold.stats.tierCounts, matchCached.stats.tierCounts);
    assert.ok(matchCold.stats.matchMs < 150, `50-account cold match phase should finish in <150ms (got ${matchCold.stats.matchMs.toFixed(2)}ms)`);
    console.log(`[e2e-real-db] 50-account real-DB roster match: cached-probe=${matchCached.stats.elapsedMs.toFixed(2)}ms, cold-incl-L1-probe=${matchCold.stats.elapsedMs.toFixed(2)}ms (matchMs=${matchCold.stats.matchMs.toFixed(2)}ms), tiers=${JSON.stringify(matchCached.stats.tierCounts)}`);
  });

  it('4. round-trips .akpack (gzip + privacy), exports #5-799-C TimelineTool JSON via native path, and exercises all 6 TacticalSandboxBridge methods', () => {
    const playbook = db.buildDefaultDemoPlaybook();
    const simRes = db.simulateWithDb(playbook);
    const stageBundle = db.getStageBundle(playbook.stageId);

    // 4a. Real .akpack export & re-import round-trip (gzipped + privacy-stripped)
    const packBuf = io.createAkpack({
      meta: { name: 'E2E Pack', dbVersion: db.getClientMeta().dbVersion, uid: 'should-be-stripped', note: 'see https://www.bilibili.com/video/BV123' },
      stages: [{ stageId: stageBundle.stage.stageId, levelId: stageBundle.stage.levelId, options: stageBundle.stage.options }],
      crisisRuneTrees: [{ seasonId: 'recalRune_season_2', stageId: stageBundle.stage.stageId, runes: stageBundle.crisisRunes.slice(0, 5) }],
      operatorPresets: [sim.presets.clonePreset('char_1042_phatm2')],
      windupFrames: playbook.windupFrames,
      playbooks: [playbook],
    }, { gzip: true, privacy: 'strip' });

    assert.equal(io.isGzip(packBuf), true);
    const { pack, warnings } = io.parseAkpack(packBuf, { withReport: true });
    assert.equal(pack.format, 'akpack');
    assert.equal(pack.meta.uid, undefined, 'uid must be stripped');
    assert.ok(!String(pack.meta.note || '').includes('bilibili.com'), 'bilibili link must be stripped');
    assert.equal(pack.stages.length, 1);
    assert.equal(pack.crisisRuneTrees[0].runes.length, 5);
    assert.equal(pack.playbooks.length, 1);
    assert.equal(io.validateAkpack(pack).ok, true);
    assert.ok(Array.isArray(warnings));

    // 4b. Dual-track TimelineTool JSON export with '#5-799-C' native path (no fragment loss!)
    const { canonicalNodes } = mainHelpers.buildHudNodesFromSim(playbook, simRes);
    assert.ok(canonicalNodes.length >= 15, 'should emit full canonical timeline nodes');
    assert.ok(canonicalNodes.some((n) => n.autoPause), 'should emit autoPause nodes');

    const hashDir = path.join(tmpDir, '#5-799-C-exports');
    const exported = runtime.exportTimelineToolJson(canonicalNodes, {
      dir: hashDir,
      name: '#5-799-C-酒神缇缇-2轨',
    });
    assert.ok(exported.path.includes('#5-799-C'), `native path must preserve #5-799-C: ${exported.path}`);
    assert.ok(!/^file:/i.test(exported.path));
    assert.ok(fs.existsSync(exported.path));
    const parsedBack = io.fromTimelineToolJson(fs.readFileSync(exported.path, 'utf8'));
    assert.equal(parsedBack.length, canonicalNodes.length);
    assert.equal(parsedBack.filter((n) => n.autoPause).length, canonicalNodes.filter((n) => n.autoPause).length);

    // 4c. TacticalSandboxBridge — all 6 methods against real DB playbook + demo accounts
    const demo = db.generateDemoAccounts(10, playbook);
    const hydratedPb = db.hydratePlaybookForSim(playbook);
    const proposals = [];
    const bridge = sim.createTacticalSandboxBridge({
      playbook: hydratedPb,
      accountPool: { accounts: demo.accounts },
      proposals,
    });

    // 1. getBattlefieldSnapshot
    const snap = bridge.getBattlefieldSnapshot({ minEnemyLevel: 'ELITE', compact: true });
    assert.equal(snap.stageId, playbook.stageId);
    assert.ok(snap.bytes <= 6000, `snapshot must stay within token/byte budget (got ${snap.bytes}B)`);
    assert.ok(snap.enemies.length >= 3);

    // 2. inspectWaveOrRoute
    const waveInfo = bridge.inspectWaveOrRoute('nhtank_1');
    assert.equal(waveInfo.found, true);
    assert.equal(waveInfo.members[0].tilesPerSec, waveInfo.members[0].ms * 0.5);

    // 3. queryCounterOperators
    const counters = bridge.queryCounterOperators({ tags: ['teleport'], excludeImmunities: ['sleep'], useGuildAccountPool: true });
    assert.ok(counters.count >= 2);
    assert.ok(counters.operators.some((o) => o.presetId === 'char_2025_shu'));
    assert.ok(counters.operators.some((o) => o.presetId === 'char_2026_yu'));

    // 4. getCurrentPlaybookState
    const curState = bridge.getCurrentPlaybookState();
    assert.equal(curState.lastSim.passed, true);
    assert.equal(curState.operators.length, 10);

    // 5. simulatePlaybookPatch
    const patchRes = bridge.simulatePlaybookPatch([
      { op: 'updateAction', actionId: 'act_myrtle_ret', set: { intent: { offsetFrames: 18 } } },
    ]);
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.passed, true);
    assert.ok(typeof patchRes.token === 'string' && patchRes.token.length === 16);

    // 6. submitVerifiedProposal (rejects unverified, accepts verified token)
    const unverified = bridge.submitVerifiedProposal({ token: '0000000000000000' }, 'unverified test');
    assert.equal(unverified.accepted, false);
    const accepted = bridge.submitVerifiedProposal({ token: patchRes.token }, '真实数据库 E2E 校验通过：延后桃金娘撤退 3 帧以保证余量');
    assert.equal(accepted.accepted, true);
    assert.equal(proposals.length, 1);
  });

  it('5. validates main.cjs security helpers, preload IPC contract completeness, and temp guard', () => {
    const pkg = require('../../package.json');
    assert.equal(runtime.timelineTool.assertAsInvoker(pkg.build), true);

    assert.equal(mainHelpers.isAllowedExternalUrl('https://prts.wiki/w/酒神'), 'https://prts.wiki/w/%E9%85%92%E7%A5%9E');
    assert.equal(mainHelpers.isAllowedExternalUrl('https://map.ark-nights.com/map/level_recalrune_02-04'), 'https://map.ark-nights.com/map/level_recalrune_02-04');
    assert.equal(mainHelpers.isAllowedExternalUrl('https://evil.example.com/x'), null);
    assert.equal(mainHelpers.isAllowedExternalUrl('javascript:alert(1)'), null);

    const flags = mainHelpers.parseCliFlags([
      'electron.exe', '.', '--capture-ui=C:\\out\\#5 ui.png', '--capture-tab=roster', '--skip-temp-guard',
    ]);
    assert.equal(flags.captureUi, 'C:\\out\\#5 ui.png');
    assert.equal(flags.captureTab, 'roster');
    assert.equal(flags.skipTempGuard, true);

    const tempCheck = io.checkTempDirectoryGuard('C:\\Users\\test\\AppData\\Local\\Temp\\Rar$EXa1234\\MujicaCCStudio.exe');
    assert.equal(tempCheck.blocked, true);

    // Verify 100% IPC channel parity between preload.cjs and main.cjs
    const preloadSrc = fs.readFileSync(path.join(__dirname, '../../src/preload.cjs'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(__dirname, '../../src/main.cjs'), 'utf8');
    const invokedChannels = [...preloadSrc.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]);
    const handledChannels = new Set([...mainSrc.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]));
    assert.ok(invokedChannels.length >= 40, `expected >=40 IPC invoke channels, got ${invokedChannels.length}`);
    for (const ch of invokedChannels) {
      assert.ok(handledChannels.has(ch), `preload IPC channel "${ch}" must be handled in main.cjs`);
    }
  });
});
