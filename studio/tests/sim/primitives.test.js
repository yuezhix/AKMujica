'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const C = require('../../src/sim/constants');
const P = require('../../src/sim/primitives');

describe('primitives', () => {
  it('handles SP recovery, lockout, permanent, power-strike, multi-charge, manual cancel & retreat refund', () => {
    // Multi-charge pool (Leizi2 S1: spInit=17, spCost=11, maxChargeTime=3, duration=-1)
    const rt = P.createSkillRuntime({ spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL', spInit: 17, spCost: 11, durationSec: -1, maxChargeTime: 3 });
    P.resetSkillOnDeploy(rt, 0);
    assert.equal(rt.charges, 1);
    assert.equal(rt.spU, 6 * C.FPS); // 17 - 11 = 6 SP left toward charge #2
    assert.equal(P.framesUntilReady(rt, 0, 3), (2 * 11 - 6) * C.FPS); // 16s = 480f
    for (let f = 1; f <= 480; f++) P.gainSp(rt, 1, f);
    assert.equal(rt.charges, 3);
    assert.equal(P.activateSkill(rt, 480), true);
    assert.equal(rt.charges, 2);
    assert.equal(rt.active, false); // INSTANT skill doesn't lock SP

    // Power strike (Tragodia S1: attack-recovery, spInit=2, spCost=2, isPowerStrike)
    const ps = P.createSkillRuntime({ spType: 'INCREASE_WHEN_ATTACK', skillType: 'AUTO', spInit: 2, spCost: 2, durationSec: -1, isPowerStrike: true, strikeCount: 1, spLockoutFrames: 15 });
    P.resetSkillOnDeploy(ps, 0);
    assert.equal(ps.charges, 1);
    assert.equal(P.activateSkill(ps, 0), true);
    assert.equal(ps.active, true);
    assert.equal(P.gainSp(ps, C.FPS, 5), false); // blocked while active
    assert.equal(P.consumePowerStrike(ps, 10), true);
    assert.equal(ps.active, false);
    assert.equal(P.gainSp(ps, C.FPS, 20), false); // blocked during 15f lockout (until f=25)
    assert.equal(P.gainSp(ps, C.FPS, 25), false); // 1/2 SP gained
    assert.equal(P.gainSp(ps, C.FPS, 30), true); // 2/2 SP -> charge ready

    // Permanent skill (Tragodia S2)
    const perm = P.createSkillRuntime({ spType: 'INCREASE_WITH_TIME', skillType: 'AUTO', spInit: 0, spCost: 25, durationSec: -1, isPermanent: true });
    P.resetSkillOnDeploy(perm, 0);
    P.gainSp(perm, 25 * C.FPS, 750);
    P.activateSkill(perm, 750);
    assert.equal(perm.active, true);
    assert.equal(perm.endFrame, Infinity);

    // Retreat refund: standard half of paid cost vs charger full initial cost
    assert.equal(P.computeRetreatRefund({ paidCost: 15, baseDeployCost: 10, subProfessionId: 'fastshot' }), 7);
    assert.equal(P.computeRetreatRefund({ paidCost: 16, baseDeployCost: 11, subProfessionId: 'charger' }), 11);
  });

  it('enforces element thresholds (NORMAL=1000, ELITE=1000, BOSS=2000) and epResistance / epDamageResistance', () => {
    const makeE = (level, epRes, epDmgRes) => ({
      alive: true, pendingPhase: null, level, hp: 50000, maxHp: 50000,
      attrs: { epResistance: epRes, epDamageResistance: epDmgRes }, statuses: {}, ep: {}, impair: null
    });
    // ELITE at 1000 (NOT 2000!)
    const elite = makeE('ELITE', 0.2, 0.25);
    // 1000 raw * (1 - 0.2) = 800 -> no burst yet
    assert.equal(P.applyElementBuildup(elite, 'NERVOUS', 1000, 10).burst, false);
    // +250 raw * 0.8 = +200 -> 1000 -> BURST! 800 * (1 - 0.25) = 600 burst damage + palsy
    const bElite = P.applyElementBuildup(elite, 'NERVOUS', 250, 20);
    assert.equal(bElite.burst, true);
    assert.equal(bElite.burstDamage, 600);
    assert.equal(P.hasStatus(elite, 'palsy', 20), true);

    // BOSS strictly requires 2000
    const boss = makeE('BOSS', 0, 0);
    assert.equal(P.applyElementBuildup(boss, 'BURN', 1500, 10).burst, false);
    const bBoss = P.applyElementBuildup(boss, 'BURN', 500, 20);
    assert.equal(bBoss.burst, true);
    assert.equal(bBoss.burstDamage, 1200);
    assert.equal(boss.resShredFlat, 20);

    // Necrosis DoT ticks every 30 frames (100/s reduced by epDamageResistance)
    const nec = makeE('NORMAL', 0, 0.5);
    assert.equal(P.applyElementBuildup(nec, 'NECROSIS', 1000, 100).burst, true);
    assert.equal(P.tickElement(nec, 129), 0);
    assert.equal(P.tickElement(nec, 130), 50);
  });

  it('implements BOSS_PHASE_GATE with zero overflow bleed-through, invuln lock, clear debuffs/EP, linkEnemies swap', () => {
    const boss = {
      enemyId: 'boss_p1', level: 'BOSS', alive: true, hp: 1000, maxHp: 1000,
      phaseIndex: 0, pendingPhase: null, invulnUntil: -1,
      attrs: { def: 200, magicResistance: 20 }, immunities: {},
      statuses: { sleep: 500 }, ep: { NERVOUS: 1800 }, impair: { element: 'BURN', start: 0, until: 400, dotPerSec: 0 },
      phases: [
        { maxHp: 1000, invulnFrames: 90 },
        { maxHp: 5000, linkEnemyId: 'boss_p2', attributes: { def: 800, magicResistance: 50 }, immunities: { sleepImmune: true } }
      ]
    };
    // Huge 99999 hit -> breaks phase 0, discards 98999 excess (zero bleed-through!)
    const hit1 = P.applyDamage(boss, 99999, 100);
    assert.equal(hit1.phaseBroken, true);
    assert.equal(hit1.killed, false);
    assert.equal(hit1.discarded, 98999);
    assert.equal(boss.hp, 0);
    assert.equal(boss.invulnUntil, 190);
    assert.equal(P.hasStatus(boss, 'sleep', 100), false); // debuffs cleared
    assert.deepEqual(boss.ep, {}); // EP cleared

    // Damage during invuln lock is completely blocked
    const blocked = P.applyDamage(boss, 5000, 150);
    assert.equal(blocked.blocked, true);
    assert.equal(boss.damageBlockedByInvuln, 5000);
    assert.equal(P.tickBossPhase(boss, 189), false);

    // Phase 2 enters cleanly at frame 190 with FULL 5000 HP and swapped linkEnemyId/stats
    assert.equal(P.tickBossPhase(boss, 190), true);
    assert.equal(boss.enemyId, 'boss_p2');
    assert.equal(boss.hp, 5000);
    assert.equal(boss.attrs.def, 800);
    assert.equal(P.isImmune(boss, 'sleep'), true);
  });

  it('detects >=1 frame control gaps and enforces friendly sleep zero-block', () => {
    const enemy = { id: 'e1', spawned: true, alive: true, leaked: false, statuses: {}, blockedBy: null, pendingPhase: null };
    const tracker = new P.ControlGapTracker([{ enemyId: 'e1', startFrame: 0, endFrame: 20, label: 'sleep chain' }]);
    for (let f = 0; f <= 20; f++) {
      if (f === 0) P.applyControl(enemy, 'sleep', 10, 0); // frames 0..9
      if (f === 11) P.applyControl(enemy, 'sleep', 10, 11); // frames 11..20 -> 1-frame drop at frame 10!
      tracker.sample(f, () => enemy);
    }
    const gaps = tracker.finish();
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].startFrame, 10);
    assert.equal(gaps[0].endFrame, 10);
    assert.equal(gaps[0].frames, 1);

    // Friendly control (Titi S2) zeroes block count until cleared
    const ally = { id: 'guard', friendlyControl: null };
    assert.equal(P.effectiveBlockCount(ally, 50, 3), 3);
    P.applyFriendlyControl(ally, 'sleep', 200, 'titi');
    assert.equal(P.effectiveBlockCount(ally, 50, 3), 0);
    P.clearFriendlyControlFrom(ally, 'titi');
    assert.equal(P.effectiveBlockCount(ally, 51, 3), 3);
  });

  it('implements DISPLACE_TELEPORT (Shu S3 sow-return & Yu S2 pull + block overflow + immunity)', () => {
    const e1 = { id: 'e1', spawned: true, alive: true, hidden: false, leaked: false, motion: 'WALK', pos: [4, 1], attrs: { blockVolume: 2 }, immunities: {}, blockedBy: null };
    const e2 = { id: 'e2', spawned: true, alive: true, hidden: false, leaked: false, motion: 'WALK', pos: [5, 2], attrs: { blockVolume: 2 }, immunities: {}, blockedBy: null };
    const eImm = { id: 'eImm', spawned: true, alive: true, hidden: false, leaked: false, motion: 'WALK', pos: [5, 0], attrs: { blockVolume: 1 }, immunities: { teleportImmune: true }, blockedBy: null };
    const r = P.teleportPullToSelf({ enemies: [e1, e2, eImm], tile: [5, 1], radius: 1, f: 100, effectiveBlock: 3, alreadyBlockedVolume: 0 });
    assert.deepEqual(r.pulled, ['e1', 'e2']);
    assert.deepEqual(r.immune, ['eImm']);
    assert.equal(r.overflow, true); // volume 4 > block 3
    assert.equal(r.overflowBy, 1);
    assert.deepEqual(e1.pos, [5, 1]);
    assert.deepEqual(eImm.pos, [5, 0]); // immune enemy stayed put

    // Shu S3 sow return at max_distance = 2.0
    const walker = { alive: true, hidden: false, pos: [6.0, 1], cpIndex: 2 };
    const mark = { tile: [4, 1], maxDistance: 2.0, cpIndex: 1 };
    assert.equal(P.sowReturnCheck(walker, mark, 120), false); // dist == 2.0
    walker.pos[0] = 6.01;
    assert.equal(P.sowReturnCheck(walker, mark, 121), true);
    assert.deepEqual(walker.pos, [4, 1]);
    assert.equal(walker.cpIndex, 1);
  });

  it('calculates DAMAGE_HIT (5% floor, flat-then-pct RES shred, sanctuary) and BUFF_AURA (Shu T2, Titi T2)', () => {
    assert.equal(P.physicalDamage(500, 10000), 25); // 5% floor
    assert.equal(P.physicalDamage(1000, 400), 600);
    // Flat-then-pct RES shred: (70 - 20) * (1 - 0.4) = 30 -> 70% damage = 700
    assert.equal(P.artsDamage(1000, 70, { flatShred: 20, pctShred: 0.4 }), 700);
    assert.equal(P.applySanctuary(1000, 0.12), 880);

    // Shu T2 + Titi T2 live aura evaluation
    const squad = [
      { id: 'shu', profession: 'TANK', factions: { nationId: 'yan', groupId: 'sui' }, auras: [{ kind: 'SHU_T2', attackSpeed: 12, atk: 0.12, maxHp: 0.12, sp: 1, intervalSec: 4, groupId: 'sui' }] },
      { id: 'yu', profession: 'TANK', factions: { nationId: 'yan', groupId: 'sui' } },
      { id: 'nian', profession: 'TANK', factions: { nationId: 'yan', groupId: 'sui' } },
      { id: 'ling', profession: 'SUPPORT', factions: { nationId: 'yan', groupId: 'sui' } },
      { id: 'titi', profession: 'MEDIC', factions: { nationId: 'sargon', groupId: null }, auras: [{ kind: 'FACTION_ASPD', attackSpeed: 24, nationIds: ['minos', 'sargon'] }] }
    ];
    const auras = P.evaluateAuras(squad, squad);
    // 3 TANKs -> +12 ASPD; 3 distinct profs (TANK/SUPPORT/MEDIC) -> +12% HP; 4 Sui -> +12% ATK + 1SP/4s
    assert.equal(auras.get('shu').aspd, 12);
    assert.equal(auras.get('shu').atkPct, 0.12);
    assert.equal(auras.get('shu').hpPct, 0.12);
    assert.equal(auras.get('shu').spEveryFrames, 120);
    // Titi gets Shu's +12 ASPD PLUS her own Sargon +24 ASPD = +36
    assert.equal(auras.get('titi').aspd, 36);
  });
});
