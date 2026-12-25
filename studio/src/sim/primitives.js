'use strict';
/**
 * Combat primitives for the 30 FPS forward simulator. Every function is pure
 * w.r.t. its explicit arguments (it mutates only the runtime objects it is
 * given) so they can be unit-tested in isolation.
 *
 *   SP / charge / power strike / permanent / manual cancel / retreat refund
 *   DISPLACE_TELEPORT   (Shu S3 sow-return, Yu S2 pull-to-self, immunity conflicts)
 *   CONTROL_SPAN        (enemy statuses + friendly control, >=1 frame gap tracking)
 *   ELEMENT_BUILDUP     (1000 NORMAL/ELITE, 2000 BOSS; epResistance / epDamageResistance)
 *   BOSS_PHASE_GATE     (zero bleed-through, invuln lock, clear debuffs, linkEnemies swap)
 *   DAMAGE_HIT          (5% physical/arts floor, flat-then-pct RES shred, sanctuary)
 *   BUFF_AURA           (live deployed count / faction auras: Shu T2, Titi T2)
 */

const C = require('./constants');
const { FPS, clamp, elementThreshold, ELEMENT_EFFECTS, IMMUNITY_KEYS, DEFAULT_SUPPRESSION_STATUSES } = C;

// ===========================================================================
// SP / CHARGE STATE MACHINE
// ===========================================================================
const SP_KIND = Object.freeze({ TIME: 'TIME', ATTACK: 'ATTACK', DAMAGE: 'DAMAGE', DEPLOY: 'DEPLOY', NONE: 'NONE' });
const SKILL_KIND = Object.freeze({ DURATION: 'DURATION', PERMANENT: 'PERMANENT', POWER_STRIKE: 'POWER_STRIKE', INSTANT: 'INSTANT', PASSIVE_NONE: 'PASSIVE_NONE' });

function normalizeSpType(spType) {
  if (spType === 1 || spType === 'INCREASE_WITH_TIME') return SP_KIND.TIME;
  if (spType === 2 || spType === 'INCREASE_WHEN_ATTACK') return SP_KIND.ATTACK;
  if (spType === 4 || spType === 'INCREASE_WHEN_TAKEN_DAMAGE') return SP_KIND.DAMAGE;
  if (spType === 8 || spType === '8' || spType === 'ON_DEPLOY') return SP_KIND.DEPLOY;
  if (spType == null) return SP_KIND.TIME;
  return SP_KIND.NONE;
}

/**
 * Classify the skill. duration > 0 => DURATION; duration <= 0 needs an explicit
 * flag: isPermanent (Tragodia S2), isPowerStrike (Tragodia S1), otherwise INSTANT
 * (multi-charge strikes such as Leizi2 S1).
 */
function classifySkill(skill) {
  const dur = Number(skill.durationSec || 0);
  if (dur > 0) return SKILL_KIND.DURATION;
  if (skill.isPermanent) return SKILL_KIND.PERMANENT;
  if (skill.isPowerStrike) return SKILL_KIND.POWER_STRIKE;
  return SKILL_KIND.INSTANT;
}

/**
 * Build a runtime skill state. SP is stored in integer "sp-frames" (1 SP = 30
 * units) so time-based recovery is +1 unit per frame and never touches floats.
 */
function createSkillRuntime(skill) {
  const s = skill || {};
  const kind = classifySkill(s);
  const spKind = normalizeSpType(s.spType);
  const skillType = s.skillType;
  const auto = skillType === 'AUTO' || skillType === 0 || spKind === SP_KIND.DEPLOY || skillType === 'PASSIVE' || skillType === 2;
  const ammoMax = Math.max(0, Math.trunc(Number(s.ammo || s.ammoMax || 0)));
  return {
    kind: ammoMax > 0 ? SKILL_KIND.PERMANENT : kind,
    spKind,
    auto: s.autoTrigger != null ? !!s.autoTrigger : auto,
    spInitU: Math.round(Number(s.spInit || 0) * FPS),
    spCostU: Math.round(Number(s.spCost || 0) * FPS),
    maxCharges: Math.max(1, Math.trunc(Number(s.maxChargeTime || 1))),
    durFrames: Math.round(Math.max(0, Number(s.durationSec || 0)) * FPS),
    strikeCount: Math.max(1, Math.trunc(Number(s.strikeCount || 1))),
    ammoMax,
    ammoLeft: 0,
    lockoutFrames: Math.max(0, Math.trunc(Number(s.spLockoutFrames || 0))),
    manualCancel: s.manualCancel !== false,
    spU: 0,
    charges: 0,
    active: false,
    startFrame: -1,
    endFrame: -1,
    strikesLeft: 0,
    lockoutUntil: 0,
    activations: 0,
    lastEndFrame: -1,
    lastEndReason: null
  };
}

function settleCharges(rt) {
  if (rt.spCostU <= 0) return;
  while (rt.spU >= rt.spCostU && rt.charges < rt.maxCharges) {
    rt.charges++;
    rt.spU -= rt.spCostU;
  }
  if (rt.charges >= rt.maxCharges) rt.spU = 0;
}

/** Called on (re)deploy: initial SP, charges cleared, skill inactive. */
function resetSkillOnDeploy(rt, f) {
  rt.active = false;
  rt.charges = 0;
  rt.strikesLeft = 0;
  rt.ammoLeft = 0;
  rt.spU = rt.spInitU;
  rt.lockoutUntil = 0;
  rt.startFrame = -1;
  rt.endFrame = -1;
  settleCharges(rt);
  if (rt.spKind === SP_KIND.DEPLOY) rt.charges = rt.maxCharges;
  void f;
}

/** Can this runtime accumulate SP right now? */
function canGainSp(rt, f) {
  if (rt.spCostU <= 0) return false;
  if (rt.charges >= rt.maxCharges) return false;
  if (f < rt.lockoutUntil) return false;
  if (rt.active && rt.kind !== SKILL_KIND.INSTANT) return false; // no SP while a duration / permanent / primed strike is up
  return true;
}

/** Add SP units (30 = 1 SP). Returns true if a new charge became available. */
function gainSp(rt, units, f) {
  if (!canGainSp(rt, f)) return false;
  const before = rt.charges;
  rt.spU += units;
  settleCharges(rt);
  return rt.charges > before;
}

function isSkillReady(rt, k) {
  const need = Math.max(1, k || 1);
  if (rt.active && rt.kind !== SKILL_KIND.INSTANT) return false;
  return rt.charges >= need;
}

/** Frames until the next charge is available assuming 1 SP/s (Infinity for non-time SP). */
function framesUntilReady(rt, f, k) {
  const need = Math.max(1, k || 1);
  if (isSkillReady(rt, need)) return 0;
  if (rt.active && rt.kind === SKILL_KIND.DURATION) {
    const rest = rt.endFrame - f;
    return rest + rt.lockoutFrames + rt.spCostU * need;
  }
  if (rt.active) return Infinity;
  if (rt.spKind !== SP_KIND.TIME) return Infinity;
  const missingCharges = need - rt.charges;
  const lock = Math.max(0, rt.lockoutUntil - f);
  return lock + Math.max(0, missingCharges * rt.spCostU - rt.spU);
}

/** Consume one charge and start the skill. */
function activateSkill(rt, f) {
  if (rt.charges <= 0) return false;
  rt.charges--;
  if (rt.maxCharges <= 1) rt.spU = 0;
  rt.activations++;
  rt.startFrame = f;
  switch (rt.kind) {
    case SKILL_KIND.DURATION:
      rt.active = true; rt.endFrame = f + rt.durFrames; break;
    case SKILL_KIND.PERMANENT:
      rt.active = true; rt.endFrame = Infinity; rt.ammoLeft = rt.ammoMax || 0; break;
    case SKILL_KIND.POWER_STRIKE:
      rt.active = true; rt.strikesLeft = rt.strikeCount; rt.endFrame = Infinity; break;
    default:
      rt.active = false; rt.endFrame = f; rt.lastEndFrame = f; rt.lastEndReason = 'instant';
  }
  return true;
}

/** End (or manually cancel) the active skill. */
function endSkill(rt, f, reason) {
  if (!rt.active) return false;
  rt.active = false;
  rt.endFrame = f;
  rt.lastEndFrame = f;
  rt.lastEndReason = reason || 'duration';
  rt.strikesLeft = 0;
  rt.ammoLeft = 0;
  rt.lockoutUntil = f + rt.lockoutFrames;
  return true;
}

/** Consume one ammo round on an ammo-based skill; ends skill when ammo hits 0. */
function consumeAmmo(rt, f, count) {
  if (!rt.active || !(rt.ammoMax > 0) || rt.ammoLeft <= 0) return false;
  rt.ammoLeft = Math.max(0, rt.ammoLeft - Math.max(1, Math.trunc(Number(count || 1))));
  if (rt.ammoLeft <= 0) endSkill(rt, f, 'ammo');
  return true;
}

/** Consume one power-strike; ends the skill once all strikes are spent. */
function consumePowerStrike(rt, f) {
  if (!rt.active || rt.kind !== SKILL_KIND.POWER_STRIKE || rt.strikesLeft <= 0) return false;
  rt.strikesLeft--;
  if (rt.strikesLeft <= 0) endSkill(rt, f, 'strike');
  return true;
}

/**
 * Retreat refund. Standard: floor(effectiveDeployCost / 2) of the cost paid for
 * the current deployment. Chargers (Bagpipe etc.) refund their full initial
 * (un-escalated) deploy cost.
 */
function computeRetreatRefund(unit) {
  const paid = Math.max(0, Number(unit.paidCost || 0));
  if (unit.fullRefundOnRetreat || unit.subProfessionId === 'charger') {
    return Math.max(0, Number(unit.baseDeployCost != null ? unit.baseDeployCost : paid));
  }
  const ratio = Number(unit.retreatRefundRatio);
  if (Number.isFinite(ratio) && ratio > 0) {
    return Math.min(paid, Math.floor(paid * clamp(ratio, 0, 1)));
  }
  return Math.floor(paid / 2);
}

// ===========================================================================
// CONTROL_SPAN
// ===========================================================================
function isImmune(enemy, status) {
  const imm = enemy && enemy.immunities;
  if (!imm) return false;
  const keys = IMMUNITY_KEYS[status] || [status, status + 'Immune'];
  for (const k of keys) if (imm[k] === true) return true;
  const attrs = enemy.attrs || enemy.attributes;
  if (attrs) for (const k of keys) if (attrs[k] === true) return true;
  return false;
}

function hasStatus(enemy, status, f) {
  const st = enemy.statuses;
  return !!st && st[status] != null && st[status] > f;
}

/**
 * Apply an enemy control status for `durationFrames` starting at frame f
 * (active on frames [f, f + duration)). Immune targets are not affected.
 */
function applyControl(enemy, status, durationFrames, f) {
  if (isImmune(enemy, status)) return { applied: false, immune: true, status };
  if (!enemy.statuses) enemy.statuses = {};
  const until = f + Math.max(0, Math.round(durationFrames));
  const prev = enemy.statuses[status];
  if (prev == null || prev < until) enemy.statuses[status] = until;
  if (status === 'palsy') enemy.palsyStacks = (hasStatus(enemy, 'palsy', f - 1) ? (enemy.palsyStacks || 0) : 0) + 1;
  return { applied: true, immune: false, status, until };
}

function clearStatuses(enemy) {
  const st = enemy.statuses;
  if (st) for (const k of Object.keys(st)) st[k] = -1; // keep object shape stable
  else enemy.statuses = {};
  enemy.palsyStacks = 0;
}

function isControlled(enemy, f, statuses) {
  const list = statuses || DEFAULT_SUPPRESSION_STATUSES;
  const st = enemy.statuses;
  if (!st) return false;
  for (let i = 0; i < list.length; i++) {
    const v = st[list[i]];
    if (v != null && v > f) return true;
  }
  return false;
}

/** Friendly-side control (e.g. Titi S2 封护 puts allies to sleep). */
function applyFriendlyControl(unit, status, untilFrame, sourceId) {
  unit.friendlyControl = { status, until: untilFrame, source: sourceId };
}
function clearFriendlyControlFrom(unit, sourceId) {
  if (unit.friendlyControl && unit.friendlyControl.source === sourceId) unit.friendlyControl = null;
}
function isFriendlyControlled(unit, f) {
  const fc = unit.friendlyControl;
  return !!fc && fc.until > f;
}
/** Effective block count: 0 while friendly-asleep / stunned. */
function effectiveBlockCount(unit, f, baseBlock) {
  if (isFriendlyControlled(unit, f)) return 0;
  return baseBlock;
}

/**
 * Tracks suppression windows and records every >= 1 frame drop gap.
 * window: { enemyId, startFrame, endFrame, statuses?, label?, countBlockAsControl? }
 */
class ControlGapTracker {
  constructor(windows) {
    this.windows = (windows || []).map((w, i) => ({
      idx: i,
      enemyId: w.enemyId,
      startFrame: Math.max(0, Math.trunc(w.startFrame || 0)),
      endFrame: Math.trunc(w.endFrame == null ? Infinity : w.endFrame),
      statuses: w.statuses || null,
      label: w.label || `control#${i + 1}`,
      countBlockAsControl: !!w.countBlockAsControl,
      openGap: null
    }));
    this.gaps = [];
  }
  /** Bind enemy references once to avoid per-frame map lookups. */
  bindEnemies(enemyById) {
    for (let i = 0; i < this.windows.length; i++) this.windows[i].enemy = enemyById.get(this.windows[i].enemyId) || null;
  }
  /** Sample frame f. lookup(enemyId) -> enemy runtime (optional if bindEnemies was called). */
  sample(f, lookup) {
    for (let i = 0; i < this.windows.length; i++) {
      const w = this.windows[i];
      if (f < w.startFrame || f > w.endFrame) continue;
      const e = w.enemy !== undefined ? w.enemy : lookup(w.enemyId);
      let controlled = true;
      if (e && e.spawned && e.alive && !e.leaked) {
        controlled = isControlled(e, f, w.statuses) || (w.countBlockAsControl && !!e.blockedBy) || (e.pendingPhase != null);
      }
      if (!controlled) {
        if (!w.openGap) w.openGap = { enemyId: w.enemyId, window: w.label, startFrame: f, endFrame: f, frames: 1 };
        else { w.openGap.endFrame = f; w.openGap.frames++; }
      } else if (w.openGap) {
        this.gaps.push(w.openGap); w.openGap = null;
      }
      if (f === w.endFrame && w.openGap) { this.gaps.push(w.openGap); w.openGap = null; }
    }
  }
  finish() {
    for (const w of this.windows) if (w.openGap) { this.gaps.push(w.openGap); w.openGap = null; }
    this.gaps.sort((a, b) => a.startFrame - b.startFrame);
    return this.gaps;
  }
}

// ===========================================================================
// DAMAGE_HIT
// ===========================================================================
function physicalDamage(atk, def, opts) {
  const o = opts || {};
  let d = Math.max(0, Number(def || 0) - Number(o.defShredFlat || 0));
  d = d * (1 - clamp(Number(o.defShredPct || 0), 0, 1));
  return Math.max(atk * 0.05, atk - d);
}

/** Arts damage with flat-THEN-percent RES shred, 5% floor. */
function artsDamage(atk, res, opts) {
  const o = opts || {};
  let r = Math.max(0, Number(res || 0) - Number(o.flatShred || 0));
  r = clamp(r * (1 - clamp(Number(o.pctShred || 0), 0, 1)), 0, 100);
  return Math.max(atk * 0.05, atk * (1 - r / 100));
}

/** Sanctuary (庇护) damage reduction on the receiving unit. */
function applySanctuary(damage, sanctuary) {
  return damage * (1 - clamp(Number(sanctuary || 0), 0, 1));
}

/** Normalize a 0..1 fraction OR 0..100 Arknights percentage resistance cleanly to [0, 1]. */
function normResistanceRate(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return clamp(n > 1 ? n / 100 : n, 0, 1);
}

/** Compute one hit on an enemy runtime given final attacker atk and damage type. */
function computeHitDamage(atk, damageType, enemy, f, opts) {
  const o = opts || {};
  const a = enemy.attrs || enemy.attributes || {};
  const t = String(damageType || 'PHYSICAL').toUpperCase();
  const deb = enemy.debuffs || null;
  let defFlat = Number(o.defShredFlat || 0);
  let defPct = Number(o.defShredPct || 0);
  let resFlat = Number(o.flatShred || 0);
  let resPct = Number(o.pctShred || 0);
  let fragile = Number(o.fragile || 0);
  let dmgAmp = Number(o.dmgAmp || 0);
  if (deb) {
    if (deb.defShredFlatUntil > f) defFlat += deb.defShredFlat;
    if (deb.defShredPctUntil > f) defPct = 1 - (1 - defPct) * (1 - clamp(deb.defShredPct, 0, 1));
    if (deb.resShredFlatUntil > f) resFlat += deb.resShredFlat;
    if (deb.resShredPctUntil > f) resPct = 1 - (1 - resPct) * (1 - clamp(deb.resShredPct, 0, 1));
    if (deb.fragileUntil > f) fragile = Math.max(fragile, deb.fragile);
    if (deb.dmgAmpUntil > f) dmgAmp += deb.dmgAmp;
  }
  let dmg;
  if (t === 'PHYSICAL') {
    const corr = enemy.impair && enemy.impair.until > f && enemy.impair.element === 'CORROSION' ? ELEMENT_EFFECTS.CORROSION.defShredPct : 0;
    dmg = physicalDamage(atk, a.def, { defShredFlat: defFlat, defShredPct: clamp(defPct + corr, 0, 1) });
    if (a.physicalDmgTakenMul != null) dmg *= Math.max(0.05, Number(a.physicalDmgTakenMul));
  } else if (t === 'ARTS' || t === 'MAGIC' || t === 'MAGICAL') {
    if (enemy.resShredUntil != null && enemy.resShredUntil > f) resFlat += Number(enemy.resShredFlat || 0);
    dmg = artsDamage(atk, a.magicResistance, { flatShred: resFlat, pctShred: resPct });
    if (a.artsDmgTakenMul != null) dmg *= Math.max(0.05, Number(a.artsDmgTakenMul));
  } else if (t === 'ELEMENT' || t === 'ELEMENTAL') {
    dmg = atk * (1 - normResistanceRate(a.epDamageResistance));
  } else if (t === 'TRUE' || t === 'REAL') {
    dmg = atk;
  } else {
    dmg = 0;
  }
  if (fragile > 0 && t !== 'TRUE' && t !== 'REAL' && t !== 'ELEMENT' && t !== 'ELEMENTAL') dmg *= (1 + fragile);
  if (dmgAmp > 0) dmg *= (1 + dmgAmp);
  if (o.damageScale) dmg *= o.damageScale;
  return dmg;
}

// ===========================================================================
// DEBUFF_SHRED / DISPLACE_FORCE / HEAL_SHIELD / UNDYING_SANCTUARY / SP_BATTERY / STEALTH_REVEAL
// ===========================================================================
function applyDebuffShred(enemy, ef, f) {
  if (!enemy || !enemy.alive) return { applied: false };
  const durFrames = Math.max(1, Math.round(Number(ef.durationSec != null ? ef.durationSec : 5) * FPS));
  const until = f + durFrames;
  if (!enemy.debuffs) {
    enemy.debuffs = {
      defShredFlat: 0, defShredFlatUntil: -1,
      defShredPct: 0, defShredPctUntil: -1,
      resShredFlat: 0, resShredFlatUntil: -1,
      resShredPct: 0, resShredPctUntil: -1,
      fragile: 0, fragileUntil: -1,
      weaken: 0, weakenUntil: -1,
      dmgAmp: 0, dmgAmpUntil: -1,
    };
  }
  const d = enemy.debuffs;
  if (Number(ef.defShredFlat) > 0) { d.defShredFlat = Math.max(d.defShredFlatUntil > f ? d.defShredFlat : 0, Number(ef.defShredFlat)); d.defShredFlatUntil = Math.max(d.defShredFlatUntil, until); }
  if (Number(ef.defShredPct) > 0) { d.defShredPct = Math.max(d.defShredPctUntil > f ? d.defShredPct : 0, clamp(Number(ef.defShredPct), 0, 1)); d.defShredPctUntil = Math.max(d.defShredPctUntil, until); }
  if (Number(ef.resShredFlat) > 0) { d.resShredFlat = Math.max(d.resShredFlatUntil > f ? d.resShredFlat : 0, Number(ef.resShredFlat)); d.resShredFlatUntil = Math.max(d.resShredFlatUntil, until); }
  if (Number(ef.resShredPct) > 0) { d.resShredPct = Math.max(d.resShredPctUntil > f ? d.resShredPct : 0, clamp(Number(ef.resShredPct), 0, 1)); d.resShredPctUntil = Math.max(d.resShredPctUntil, until); }
  if (Number(ef.fragile) > 0) { d.fragile = Math.max(d.fragileUntil > f ? d.fragile : 0, Number(ef.fragile)); d.fragileUntil = Math.max(d.fragileUntil, until); }
  if (Number(ef.weaken) > 0) { d.weaken = Math.max(d.weakenUntil > f ? d.weaken : 0, clamp(Number(ef.weaken), 0, 1)); d.weakenUntil = Math.max(d.weakenUntil, until); }
  if (Number(ef.dmgAmp) > 0) { d.dmgAmp = Math.max(d.dmgAmpUntil > f ? d.dmgAmp : 0, Number(ef.dmgAmp)); d.dmgAmpUntil = Math.max(d.dmgAmpUntil, until); }
  return { applied: true, until };
}

/**
 * Push / pull force displacement governed by (forceLevel - enemy.massLevel).
 * Effective shift:
 *   diff <= -2 => 0 (too heavy)
 *   diff === -1 => 0.35 tiles
 *   diff === 0  => 0.75 tiles
 *   diff === 1  => 1.35 tiles
 *   diff >= 2   => 2.0 + 0.5*(diff-2) tiles (capped at 3.5)
 */
function applyForceDisplace(params) {
  const { enemy, originTile, direction, forceLevel, f } = params;
  if (!enemy || !enemy.alive || enemy.hidden || enemy.leaked) return { moved: false, tiles: 0, reason: 'inactive' };
  if (isImmune(enemy, 'teleport')) return { moved: false, tiles: 0, immune: true, reason: 'immune' };
  const mass = Number((enemy.attrs && enemy.attrs.massLevel) != null ? enemy.attrs.massLevel : (enemy.massLevel || 0));
  const force = Number(forceLevel != null ? forceLevel : 1);
  const diff = force - mass;
  if (diff <= -2) return { moved: false, tiles: 0, reason: 'too_heavy', mass, force };
  const shift = diff === -1 ? 0.35 : (diff === 0 ? 0.75 : (diff === 1 ? 1.35 : Math.min(3.5, 2.0 + 0.5 * (diff - 2))));
  const dx = enemy.pos[0] - originTile[0];
  const dy = enemy.pos[1] - originTile[1];
  const len = Math.sqrt(dx * dx + dy * dy);
  const ux = len > 1e-6 ? dx / len : 1;
  const uy = len > 1e-6 ? dy / len : 0;
  const sign = String(direction || 'push').toLowerCase() === 'pull' ? -1 : 1;
  const step = sign < 0 ? Math.min(shift, len) : shift;
  enemy.pos[0] += ux * step * sign;
  enemy.pos[1] += uy * step * sign;
  enemy.lastForceFrame = f;
  return { moved: step > 0, tiles: Math.round(step * 100) / 100, mass, force };
}

function applyHealShield(unit, ef, baseAtk, f) {
  if (!unit || !unit.deployed) return { healed: 0, shield: 0 };
  const heal = Math.max(0, Number(ef.healFlat || 0) + Number(ef.healScale || 0) * Number(baseAtk || 0));
  const shield = Math.max(0, Number(ef.shieldAmount || 0) + Number(ef.shieldAtkRatio || 0) * Number(baseAtk || 0));
  if (shield > 0) {
    unit.shield = Math.max(unit.shield || 0, shield);
    unit.shieldUntil = f + Math.round(Math.max(1, Number(ef.durationSec || 10)) * FPS);
  }
  unit.totalHealed = (unit.totalHealed || 0) + heal;
  return { healed: heal, shield };
}

function applyUndyingSanctuary(unit, ef, f) {
  if (!unit || !unit.deployed) return { applied: false };
  const dur = Math.round(Math.max(1, Number(ef.durationSec || ef.undyingSec || 6)) * FPS);
  if (Number(ef.undyingSec) > 0) {
    unit.undyingUntil = Math.max(unit.undyingUntil || -1, f + Math.round(Number(ef.undyingSec) * FPS));
  }
  if (Number(ef.sanctuary) > 0) {
    unit.sanctuary = Math.max(unit.sanctuaryUntil > f ? (unit.sanctuary || 0) : 0, clamp(Number(ef.sanctuary), 0, 0.95));
    unit.sanctuaryUntil = Math.max(unit.sanctuaryUntil || -1, f + dur);
  }
  return { applied: true, undyingUntil: unit.undyingUntil || -1, sanctuary: unit.sanctuary || 0 };
}

function applySpBattery(targets, ef, f) {
  const spAmt = Number(ef.spAmount || 0);
  if (!(spAmt > 0)) return 0;
  let charged = 0;
  for (const ally of (targets || [])) {
    if (!ally || !ally.deployed || !ally.rt) continue;
    if (gainSp(ally.rt, Math.round(spAmt * FPS), f) || ally.rt.spU > 0) charged++;
  }
  return charged;
}

function revealStealthEnemies(enemies, originTile, radius, durationFrames, f) {
  let count = 0;
  const r = Number(radius != null ? radius : 3.5) + 0.5 + 1e-9;
  const until = f + Math.max(1, Math.round(durationFrames || 1));
  for (const e of (enemies || [])) {
    if (!e || !e.spawned || !e.alive || e.leaked) continue;
    if (dist(e.pos, originTile) <= r) {
      e.stealthRevealedUntil = Math.max(e.stealthRevealedUntil || -1, until);
      count++;
    }
  }
  return count;
}

// ===========================================================================
// BOSS_PHASE_GATE
// ===========================================================================
/**
 * Apply damage through the boss phase gate.
 * - invulnerable (transition lock): damage ignored, accounted in damageBlockedByInvuln
 * - lethal damage with a next phase: excess is DISCARDED (zero bleed-through),
 *   enemy enters invulnFrames transition, statuses + EP bars cleared
 */
function applyDamage(enemy, amount, f) {
  const res = { dealt: 0, killed: false, phaseBroken: false, blocked: false, discarded: 0 };
  if (!enemy.alive || !(amount > 0)) return res;
  if (enemy.invulnUntil != null && f < enemy.invulnUntil) {
    enemy.damageBlockedByInvuln = (enemy.damageBlockedByInvuln || 0) + amount;
    res.blocked = true;
    return res;
  }
  if (amount >= enemy.hp) {
    const phases = enemy.phases || [];
    const idx = enemy.phaseIndex || 0;
    res.dealt = enemy.hp;
    if (idx < phases.length - 1) {
      res.discarded = amount - enemy.hp;
      enemy.overflowDiscarded = (enemy.overflowDiscarded || 0) + res.discarded;
      enemy.hp = 0;
      const lock = Math.max(1, Math.trunc(Number(phases[idx].invulnFrames != null ? phases[idx].invulnFrames : (phases[idx + 1].invulnFrames || 0)) || 1));
      enemy.invulnUntil = f + lock;
      enemy.pendingPhase = idx + 1;
      clearStatuses(enemy);
      resetElement(enemy);
      (enemy.phaseHistory || (enemy.phaseHistory = [])).push({ phase: idx, brokenAt: f, discarded: res.discarded, invulnUntil: enemy.invulnUntil });
      res.phaseBroken = true;
    } else {
      enemy.hp = 0;
      enemy.alive = false;
      enemy.killFrame = f;
      res.killed = true;
    }
    enemy.damageTaken = (enemy.damageTaken || 0) + res.dealt;
    return res;
  }
  enemy.hp -= amount;
  enemy.damageTaken = (enemy.damageTaken || 0) + amount;
  res.dealt = amount;
  return res;
}

/** Finish a pending phase transition once the invuln lock has elapsed. */
function tickBossPhase(enemy, f) {
  if (enemy.pendingPhase == null || f < enemy.invulnUntil) return false;
  const idx = enemy.pendingPhase;
  const ph = enemy.phases[idx] || {};
  enemy.phaseIndex = idx;
  enemy.pendingPhase = null;
  if (ph.attributes) enemy.attrs = Object.assign({}, enemy.attrs, ph.attributes);
  if (ph.immunities) enemy.immunities = Object.assign({}, enemy.immunities, ph.immunities);
  if (ph.linkEnemyId) enemy.enemyId = ph.linkEnemyId;
  enemy.maxHp = Number(ph.maxHp != null ? ph.maxHp : (ph.attributes && ph.attributes.maxHp) || enemy.maxHp);
  enemy.hp = enemy.maxHp;
  return true;
}

// ===========================================================================
// ELEMENT_BUILDUP
// ===========================================================================
function resetElement(enemy) {
  enemy.ep = {};
  enemy.impair = null;
  enemy.resShredUntil = null;
  enemy.resShredFlat = 0;
}

/**
 * Accumulate elemental buildup (scaled by 1 - epResistance). On reaching the
 * threshold (1000 NORMAL/ELITE, 2000 BOSS) the bar bursts: burst elemental
 * damage (scaled by 1 - epDamageResistance) + element impairment.
 * Returns { added, burst, burstDamage, element }. Caller applies burstDamage
 * through applyDamage().
 */
function applyElementBuildup(enemy, element, rawAmount, f) {
  const el = String(element || '').toUpperCase();
  const out = { added: 0, burst: false, burstDamage: 0, element: el };
  if (!enemy.alive || enemy.pendingPhase != null || !(rawAmount > 0)) return out;
  if (enemy.impair && enemy.impair.until > f && enemy.impair.element === el) return out; // bar locked during impairment
  const a = enemy.attrs || {};
  const amount = rawAmount * (1 - normResistanceRate(a.epResistance));
  if (!enemy.ep) enemy.ep = {};
  enemy.ep[el] = (enemy.ep[el] || 0) + amount;
  out.added = amount;
  const threshold = elementThreshold(enemy.level);
  if (enemy.ep[el] >= threshold - 1e-9) {
    enemy.ep[el] = 0;
    const eff = ELEMENT_EFFECTS[el] || { burstDamage: 0, impairFrames: 10 * FPS };
    const epDmgRes = normResistanceRate(a.epDamageResistance);
    enemy.impair = { element: el, start: f, until: f + eff.impairFrames, dotPerSec: (eff.dotPerSec || 0) * (1 - epDmgRes) };
    out.burst = true;
    out.burstDamage = (eff.burstDamage || 0) * (1 - epDmgRes);
    if (el === 'NERVOUS' && eff.status) applyControl(enemy, eff.status, eff.statusFrames, f);
    if (el === 'BURN') { enemy.resShredFlat = eff.resShredFlat; enemy.resShredUntil = f + eff.impairFrames; }
    if (el === 'NECROSIS') enemy.weakenUntil = f + eff.impairFrames;
    enemy.bursts = (enemy.bursts || 0) + 1;
    (enemy.burstLog || (enemy.burstLog = [])).push({ frame: f, element: el, threshold });
  }
  return out;
}

/** Per-frame elemental DoT (necrosis). Returns elemental damage to apply this frame. */
function tickElement(enemy, f) {
  const imp = enemy.impair;
  if (!imp) return 0;
  if (f >= imp.until) { enemy.impair = null; return 0; }
  if (imp.dotPerSec > 0 && f > imp.start && (f - imp.start) % FPS === 0) return imp.dotPerSec;
  return 0;
}

// ===========================================================================
// DISPLACE_TELEPORT
// ===========================================================================
function dist(a, b) { const dx = a[0] - b[0], dy = a[1] - b[1]; return Math.sqrt(dx * dx + dy * dy); }
/** Tile containing a continuous position (epsilon absorbs 1/60-step float drift). */
function tileOf(pos) { return [Math.floor(pos[0] + 0.5 + 1e-6), Math.floor(pos[1] + 0.5 + 1e-6)]; }
function manhattan(a, b) { return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]); }

/**
 * Yu S2: force-teleport ground-reachable enemies within `radius` (Manhattan,
 * x-1 => 1) of `tile` onto the tile. Immune enemies are reported (not moved).
 * Checks blockCnt / blockVolume overflow.
 */
function teleportPullToSelf(params) {
  const { enemies, tile, radius, f, effectiveBlock, alreadyBlockedVolume } = params;
  const pulled = [], immune = [];
  let volume = Number(alreadyBlockedVolume || 0);
  for (const e of enemies) {
    if (!e.spawned || !e.alive || e.hidden || e.leaked || e.motion === 'FLY') continue;
    if (manhattan(tileOf(e.pos), tile) > radius) continue;
    if (isImmune(e, 'teleport')) { immune.push(e.id); continue; }
    e.pos[0] = tile[0]; e.pos[1] = tile[1];
    e.teleports = (e.teleports || 0) + 1;
    e.lastTeleportFrame = f;
    pulled.push(e.id);
    if (!e.blockedBy) volume += Math.max(1, Number((e.attrs && e.attrs.blockVolume) > 0 ? e.attrs.blockVolume : 1));
  }
  return { pulled, immune, volume, overflow: volume > effectiveBlock, overflowBy: Math.max(0, volume - effectiveBlock) };
}

/**
 * Shu S3 sow-return: once marked on a sowed tile, an enemy that drifts more
 * than `maxDistance` tiles away is teleported back to the tile (route segment
 * restored to the one it was on when marked).
 */
function sowReturnCheck(enemy, mark, f) {
  if (!mark || !enemy.alive || enemy.hidden) return false;
  if (dist(enemy.pos, mark.tile) > mark.maxDistance + 1e-9) {
    enemy.pos[0] = mark.tile[0]; enemy.pos[1] = mark.tile[1];
    enemy.cpIndex = mark.cpIndex;
    enemy.moveTarget = null;
    enemy.teleports = (enemy.teleports || 0) + 1;
    enemy.lastTeleportFrame = f;
    return true;
  }
  return false;
}

// ===========================================================================
// BUFF_AURA
// ===========================================================================
/**
 * Evaluate live auras for the currently deployed units.
 * auras come from unit.auras: [{ kind, ... }]
 *   SHU_T2        { attackSpeed, atk, maxHp, sp, intervalSec, groupId: 'sui', minSameProfession: 3, minDistinct: 3, minGroupInSquad: 4 }
 *   FACTION_ASPD  { attackSpeed, nationIds: ['minos','sargon'] }   (Titi T2)
 *   ALLY_ASPD / ALLY_ATK { value }                                  (generic)
 * Returns Map(unitId -> { aspd, atkPct, hpPct, spEveryFrames, spAmount, sources: [] })
 */
function evaluateAuras(deployed, squad) {
  const out = new Map();
  for (const u of deployed) out.set(u.id, { aspd: 0, atkPct: 0, hpPct: 0, spEveryFrames: 0, spAmount: 0, sources: [] });
  const profCount = {};
  for (const u of deployed) if (!u.isToken) profCount[u.profession] = (profCount[u.profession] || 0) + 1;
  const distinct = Object.keys(profCount).length;
  const maxSame = Object.values(profCount).reduce((m, v) => Math.max(m, v), 0);
  for (const src of deployed) {
    if (!src.auras || !src.auras.length) continue;
    for (const a of src.auras) {
      if (a.kind === 'SHU_T2') {
        const sameOk = maxSame >= (a.minSameProfession || 3);
        const distinctOk = distinct >= (a.minDistinct || 3);
        const groupCount = (squad || deployed).filter((u) => u.factions && u.factions.groupId === (a.groupId || 'sui')).length;
        const groupOk = groupCount >= (a.minGroupInSquad || 4);
        for (const u of deployed) {
          const r = out.get(u.id);
          if (sameOk && a.attackSpeed) { r.aspd += a.attackSpeed; r.sources.push(src.id + ':T2-aspd'); }
          if (distinctOk && a.maxHp) r.hpPct += a.maxHp;
          if (groupOk) {
            if (a.atk) r.atkPct += a.atk;
            if (a.sp && a.intervalSec) { r.spEveryFrames = Math.round(a.intervalSec * FPS); r.spAmount = a.sp; }
          }
        }
      } else if (a.kind === 'FACTION_ASPD') {
        const nations = new Set(a.nationIds || []);
        for (const u of deployed) {
          if (u.factions && nations.has(u.factions.nationId)) { const r = out.get(u.id); r.aspd += a.attackSpeed || 0; r.sources.push(src.id + ':faction-aspd'); }
        }
      } else if (a.kind === 'ALLY_ASPD') {
        for (const u of deployed) out.get(u.id).aspd += a.value || 0;
      } else if (a.kind === 'ALLY_ATK') {
        for (const u of deployed) out.get(u.id).atkPct += a.value || 0;
      }
    }
  }
  return out;
}

module.exports = {
  SP_KIND,
  SKILL_KIND,
  normalizeSpType,
  classifySkill,
  createSkillRuntime,
  resetSkillOnDeploy,
  canGainSp,
  gainSp,
  isSkillReady,
  framesUntilReady,
  activateSkill,
  endSkill,
  consumePowerStrike,
  consumeAmmo,
  computeRetreatRefund,
  isImmune,
  hasStatus,
  applyControl,
  clearStatuses,
  isControlled,
  applyFriendlyControl,
  clearFriendlyControlFrom,
  isFriendlyControlled,
  effectiveBlockCount,
  ControlGapTracker,
  physicalDamage,
  artsDamage,
  applySanctuary,
  computeHitDamage,
  applyDebuffShred,
  applyForceDisplace,
  applyHealShield,
  applyUndyingSanctuary,
  applySpBattery,
  revealStealthEnemies,
  applyDamage,
  tickBossPhase,
  resetElement,
  applyElementBuildup,
  tickElement,
  teleportPullToSelf,
  sowReturnCheck,
  evaluateAuras,
  dist,
  tileOf,
  manhattan
};
