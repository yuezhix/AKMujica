'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const presets = require('../../src/sim/presets');
const { createTacticalSandboxBridge } = require('../../src/sim/sandbox_bridge');
const fx = require('./fixtures');

const REQUIRED_18 = [
  'char_1042_phatm2', 'char_4056_titi', 'char_1043_leizi2', 'char_2025_shu', 'char_2026_yu',
  'char_1035_wisdel', 'char_4133_logos', 'char_4064_mlynar', 'char_4087_ines', 'char_222_bpipe',
  'char_151_myrtle', 'char_479_sleach', 'char_358_lisa', 'char_206_gnosis', 'char_1028_texas2',
  'char_1029_yato2', 'char_003_kalts', 'char_4048_doroth'
];

const REQUIRED_CC5 = [
  'char_4228_closur', 'char_249_mlyss', 'char_4204_mantra', 'char_2027_wang', 'char_4179_monstr'
];

describe('presets', () => {
  it('ships all required high-frequency operator preset cards (incl. CC#5) with valid editable JSON schemas', () => {
    assert.ok(presets.BUILTIN_PRESET_IDS.length >= REQUIRED_18.length + REQUIRED_CC5.length);
    for (const id of [...REQUIRED_18, ...REQUIRED_CC5]) {
      const card = presets.getPreset(id);
      assert.ok(card, `missing preset ${id}`);
      const v = presets.validatePresetCard(card);
      assert.equal(v.ok, true, `${id} invalid: ${v.errors.join(', ')}`);
      const stats = presets.resolvePresetStats(id, { potential: 6, trust: 100 });
      assert.equal(stats.charId, id);
      assert.ok(stats.maxHp > 0 && stats.atk > 0 && stats.baseAttackTime > 0);
    }
    // Clone, edit, register, then reset
    const edited = presets.clonePreset('char_2025_shu');
    edited.presetId = 'custom_shu_variant';
    edited.base.cost = 18;
    presets.registerPreset(edited);
    assert.equal(presets.resolvePresetStats('custom_shu_variant', { potential: 1 }).cost, 18);
    presets.resetPresets();
    assert.equal(presets.getPreset('custom_shu_variant'), null);
  });
});

describe('TacticalSandboxBridge (6 pure-JSON token-bounded methods)', () => {
  function makeContext() {
    const proposals = [];
    const pb = fx.benchmarkBurstBoss(1000); // Tight deadline (1000f) -> initially FAILS (boss dies at 1372f)
    const accountPool = {
      accounts: [
        { accountId: 'acc_full', name: '满配号', operators: {
          char_2026_yu: { elite: 2, level: 90, potential: 6, skillLevel: 10 },
          char_1042_phatm2: { elite: 2, level: 90, potential: 6, skillLevel: 10 },
          char_4133_logos: { elite: 2, level: 90, potential: 6, skillLevel: 10 },
          char_1035_wisdel: { elite: 2, level: 90, potential: 6, skillLevel: 10 },
          char_2025_shu: { elite: 2, level: 90, potential: 6, skillLevel: 10 }
        } },
        { accountId: 'acc_missing', name: '缺卡号', operators: {
          char_2026_yu: { elite: 2, level: 90, potential: 1, skillLevel: 10 },
          char_4133_logos: { elite: 2, level: 90, potential: 1, skillLevel: 10 }
        } }
      ]
    };
    return { playbook: pb, accountPool, proposals };
  }

  it('1) getBattlefieldSnapshot stays compact (< 6KB), filters NORMAL by default, and enforces byte budget', () => {
    const ctx = makeContext();
    // Flood with 150 NORMAL enemies + 10 ELITE + 1 BOSS to stress token budget
    for (let i = 0; i < 150; i++) ctx.playbook.enemies.push(fx.enemy('mob_' + i, { level: 'NORMAL', spawnFrame: i * 10, waveId: 'wave_mob' }));
    const bridge = createTacticalSandboxBridge(ctx);
    const snap = bridge.getBattlefieldSnapshot({ minEnemyLevel: 'ELITE', compact: true });
    assert.equal(snap.filteredOut.NORMAL, 150);
    assert.equal(snap.enemies.length, 2); // escort + boss
    assert.ok(JSON.stringify(snap).length < 6000);

    // Even when requesting NORMAL on 152 enemies, byte budget caps output <= ~6KB with truncated=true
    const big = bridge.getBattlefieldSnapshot({ minEnemyLevel: 'NORMAL', compact: true });
    assert.equal(big.truncated, true);
    assert.ok(JSON.stringify(big).length <= 6200);
  });

  it('2) inspectWaveOrRoute drills into enemyId, waveId, and handles unknown IDs', () => {
    const bridge = createTacticalSandboxBridge({ playbook: fx.benchmarkPermaControl() });
    const byEnemy = bridge.inspectWaveOrRoute('elite_a');
    assert.equal(byEnemy.found, true);
    assert.equal(byEnemy.kind, 'enemy');
    assert.equal(byEnemy.members[0].tilesPerSec, 0.5);

    const byWave = bridge.inspectWaveOrRoute('wave_1');
    assert.equal(byWave.found, true);
    assert.equal(byWave.kind, 'wave');
    assert.equal(byWave.count, 4);

    assert.equal(bridge.inspectWaveOrRoute('does_not_exist').found, false);
  });

  it('3) queryCounterOperators filters by tags, excludes blocked immunities, and checks guild account pool', () => {
    const bridge = createTacticalSandboxBridge(makeContext());
    const teleporters = bridge.queryCounterOperators({ tags: ['teleport'], excludeImmunities: [], useGuildAccountPool: true });
    assert.ok(teleporters.operators.some((o) => o.presetId === 'char_2025_shu'));
    assert.ok(teleporters.operators.some((o) => o.presetId === 'char_2026_yu'));
    assert.equal(teleporters.operators.find((o) => o.presetId === 'char_2026_yu').ownerCount, 2);

    // Exclude teleport-immune counters -> Shu & Yu disappear
    const filtered = bridge.queryCounterOperators({ tags: ['teleport'], excludeImmunities: ['teleport'] });
    assert.equal(filtered.count, 0);
  });

  it('4) getCurrentPlaybookState returns compact JSON state and last simulation metrics', () => {
    const bridge = createTacticalSandboxBridge(makeContext());
    const st = bridge.getCurrentPlaybookState();
    assert.equal(st.playbookId, 'bench_burst_boss');
    assert.equal(st.operators.length, 4);
    assert.equal(st.lastSim.passed, false); // tight 1000f deadline
    assert.ok(st.token && st.token.length === 16);
  });

  it('5) simulatePlaybookPatch runs in < 5ms, returns failureFrameSnapshot on failure, and checks accountId', () => {
    const bridge = createTacticalSandboxBridge(makeContext());
    // Warm up JIT
    for (let i = 0; i < 10; i++) bridge.simulatePlaybookPatch([]);

    // Patch fails under tight deadline -> returns failureFrameSnapshot
    const fail = bridge.simulatePlaybookPatch([], { accountId: 'acc_full' });
    assert.equal(fail.ok, true);
    assert.equal(fail.passed, false);
    assert.ok(fail.failureFrameSnapshot);
    assert.equal(fail.failureFrameSnapshot.violation.type, 'KILL_DEADLINE_MISSED');

    // Missing operators on acc_missing -> flagged in accountGaps
    const miss = bridge.simulatePlaybookPatch([{ op: 'replace', path: '/objectives/kills/0/byFrame', value: 2000 }], { accountId: 'acc_missing' });
    assert.equal(miss.passed, false);
    assert.ok(miss.accountGaps.includes('char_1042_phatm2'));
    assert.ok(miss.accountGaps.includes('char_1035_wisdel'));

    // Passing patch on acc_full, averaged over 10 runs strictly < 5ms
    let totalPatchMs = 0;
    for (let i = 0; i < 10; i++) {
      const pass = bridge.simulatePlaybookPatch([{ op: 'replace', path: '/objectives/kills/0/byFrame', value: 2000 }], { accountId: 'acc_full' });
      assert.equal(pass.passed, true);
      totalPatchMs += pass.elapsedMs;
    }
    assert.ok(totalPatchMs / 10 < 5, `expected simulatePlaybookPatch avg < 5ms, got ${(totalPatchMs / 10).toFixed(3)}ms`);
  });

  it('6) submitVerifiedProposal rejects unverified/failed plans and accepts verified passing plans', () => {
    const ctx = makeContext();
    const bridge = createTacticalSandboxBridge(ctx);
    const patchOps = [{ op: 'replace', path: '/objectives/kills/0/byFrame', value: 2000 }];

    // Reject unverified plan (never simulated)
    const unverified = bridge.submitVerifiedProposal({ patchOps, accountId: 'acc_full' }, 'untested');
    assert.equal(unverified.accepted, false);
    assert.equal(unverified.reason, 'UNVERIFIED');

    // Reject failed plan even after simulating
    const failRes = bridge.simulatePlaybookPatch([], { accountId: 'acc_full' });
    const rejectedFail = bridge.submitVerifiedProposal({ token: failRes.token }, 'tried failed');
    assert.equal(rejectedFail.accepted, false);

    // Simulate passing patch -> reject missing rationale -> accept with rationale
    const passRes = bridge.simulatePlaybookPatch(patchOps, { accountId: 'acc_full' });
    assert.equal(passRes.passed, true);
    assert.equal(bridge.submitVerifiedProposal({ token: passRes.token }, '').accepted, false);

    const accepted = bridge.submitVerifiedProposal({ token: passRes.token, accountId: 'acc_full' }, 'Adjusted boss kill deadline after phase invuln lock.');
    assert.equal(accepted.accepted, true);
    assert.equal(ctx.proposals.length, 1);
    assert.equal(ctx.proposals[0].token, passRes.token);
  });

  it('keeps studio/src/sim/ 100% zero-DOM and zero-Electron CommonJS', () => {
    const simDir = path.resolve(__dirname, '../../src/sim');
    const files = fs.readdirSync(simDir).filter((f) => f.endsWith('.js'));
    assert.equal(files.length, 11);
    for (const f of files) {
      const src = fs.readFileSync(path.join(simDir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
      assert.equal(/\brequire\s*\(\s*['"]electron['"]\s*\)/.test(src), false, `${f} must not require electron`);
      assert.equal(/\b(window|document)\./.test(src), false, `${f} must not reference DOM`);
    }
  });
});
