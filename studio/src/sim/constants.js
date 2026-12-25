'use strict';
/**
 * Mujica CC Studio - simulation constants & frame/time helpers.
 * Zero DOM / zero Electron. Pure CommonJS so it runs under `node --test`,
 * the Electron 35 main process and headless AI/MCP bridges alike.
 */

const FPS = 30;

/** Numeric clamp. */
function clamp(x, lo, hi) {
  return x < lo ? lo : (x > hi ? hi : x);
}

/**
 * C#/.NET (Unity Mathf.RoundToInt / Math.Round default) banker's rounding:
 * exact .5 ties go to the nearest EVEN integer. A tiny epsilon absorbs IEEE
 * noise such as 1.2 * 30 * 100 / 100 === 36.00000000000001.
 */
function roundHalfToEven(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return n;
  const f = Math.floor(n);
  const diff = n - f;
  if (Math.abs(diff - 0.5) < 1e-9) return (f % 2 === 0) ? f : f + 1;
  return Math.round(n);
}

/**
 * Attack interval in frames, exactly as the client computes it:
 * round_half_even(baseAttackTime * 30 * 100 / clamp(attackSpeed, 20, 600)).
 */
function calcAttackIntervalFrames(baseAttackTime, attackSpeed, opts) {
  const o = opts || {};
  const minAspd = o.minAspd == null ? 20 : o.minAspd;
  const maxAspd = o.maxAspd == null ? 600 : o.maxAspd;
  const aspd = clamp(Number(attackSpeed), minAspd, maxAspd);
  return roundHalfToEven(Number(baseAttackTime) * FPS * 100 / aspd);
}

/**
 * Windup (attack/skill "抬手") frames recorded at a baseline ASPD scale
 * inversely with the live ASPD (e.g. Shu S3 / Titi T2 / slow runes).
 */
function scaleWindupFrames(baseWindupFrames, baselineAspd, currentAspd) {
  const base = Math.max(0, Number(baseWindupFrames) || 0);
  if (base === 0) return 0;
  const b = clamp(Number(baselineAspd) || 100, 20, 600);
  const c = clamp(Number(currentAspd) || 100, 20, 600);
  return Math.max(0, roundHalfToEven(base * b / c));
}

const PROFESSION = Object.freeze({
  PIONEER: 1,
  WARRIOR: 2,
  TANK: 4,
  SNIPER: 8,
  CASTER: 16,
  MEDIC: 32,
  SUPPORT: 64,
  SPECIAL: 128,
  TRAP: 256,
  TOKEN: 512
});
const PROFESSION_ALL = 1023;

const BUILDABLE_MASK = Object.freeze({ NONE: 0, MELEE: 1, RANGED: 2, ALL: 3 });

/** Profession name (or numeric bit) -> bit. Unknown -> 0. */
function professionBit(profession) {
  if (typeof profession === 'number') return profession;
  const key = String(profession || '').toUpperCase();
  return PROFESSION[key] || 0;
}

/** Parse a professionMask that may be a number, 'ALL', or 'PIONEER|WARRIOR'. */
function parseProfessionMask(mask) {
  if (mask == null || mask === '') return PROFESSION_ALL;
  if (typeof mask === 'number') return mask;
  const s = String(mask).trim().toUpperCase();
  if (/^\d+$/.test(s)) return Number(s);
  if (s === 'ALL') return PROFESSION_ALL;
  if (s === 'NONE') return 0;
  return s.split(/[|,\s]+/).reduce((m, p) => m | (PROFESSION[p] || 0), 0);
}

/** Parse a buildableMask that may be a number or 'ALL' / 'MELEE' / 'RANGED' / 'MELEE|RANGED'. */
function parseBuildableMask(mask) {
  if (mask == null || mask === '') return BUILDABLE_MASK.ALL;
  if (typeof mask === 'number') return mask;
  const s = String(mask).trim().toUpperCase();
  if (/^\d+$/.test(s)) return Number(s);
  return s.split(/[|,\s]+/).reduce((m, p) => m | (BUILDABLE_MASK[p] || 0), 0);
}

function positionBit(position) {
  const p = String(position || '').toUpperCase();
  if (p === 'MELEE') return BUILDABLE_MASK.MELEE;
  if (p === 'RANGED') return BUILDABLE_MASK.RANGED;
  if (p === 'ALL') return BUILDABLE_MASK.ALL;
  return BUILDABLE_MASK.NONE;
}

/** Elemental damage thresholds: NORMAL and ELITE are BOTH 1000; only BOSS is 2000. */
const ELEMENT_THRESHOLDS = Object.freeze({ NORMAL: 1000, ELITE: 1000, BOSS: 2000 });

function elementThreshold(enemyLevel) {
  const lv = String(enemyLevel || 'NORMAL').toUpperCase();
  return lv === 'BOSS' ? ELEMENT_THRESHOLDS.BOSS : (lv === 'ELITE' ? ELEMENT_THRESHOLDS.ELITE : ELEMENT_THRESHOLDS.NORMAL);
}

/**
 * Elemental impairment ("爆条") outcomes. All burst/DoT damage is elemental
 * damage, reduced by the enemy's epDamageResistance.
 */
const ELEMENT_EFFECTS = Object.freeze({
  NERVOUS: { burstDamage: 800, impairFrames: 10 * FPS, status: 'palsy', statusFrames: 5 * FPS, stackable: true },
  BURN: { burstDamage: 1200, impairFrames: 10 * FPS, resShredFlat: 20 },
  NECROSIS: { burstDamage: 0, impairFrames: 15 * FPS, dotPerSec: 100, weaken: 0.5 },
  CORROSION: { burstDamage: 0, impairFrames: 15 * FPS, defShredPct: 0.15 }
});

/** Enemy control statuses tracked by CONTROL_SPAN. */
const CONTROL_STATUSES = Object.freeze(['sleep', 'root', 'stun', 'frozen', 'attract', 'sluggish', 'tremble', 'palsy', 'levitate', 'silence']);
/** Statuses that stop enemy movement. */
const MOVE_STOP_STATUSES = Object.freeze(['sleep', 'root', 'stun', 'frozen', 'attract', 'levitate']);
/** Statuses that stop enemy attacks. */
const ATTACK_STOP_STATUSES = Object.freeze(['sleep', 'stun', 'frozen', 'tremble', 'palsy', 'levitate', 'attract']);
/** Default statuses counted as "controlled" inside a suppression window. */
const DEFAULT_SUPPRESSION_STATUSES = Object.freeze(['sleep', 'root', 'stun', 'frozen', 'attract', 'sluggish', 'tremble', 'palsy', 'levitate']);
/** Movement multiplier while sluggish (停顿: move speed -80%). */
const SLUGGISH_MOVE_FACTOR = 0.2;

/** status -> immunity flag names accepted on enemy.immunities (DB uses both styles). */
const IMMUNITY_KEYS = Object.freeze({
  sleep: ['sleep', 'sleepImmune'],
  root: ['groundBound', 'groundBoundImmune', 'root', 'rootImmune'],
  stun: ['stun', 'stunImmune'],
  frozen: ['frozen', 'frozenImmune'],
  attract: ['attract', 'attractImmune'],
  sluggish: ['sluggish', 'sluggishImmune'],
  tremble: ['feared', 'fearedImmune', 'tremble', 'trembleImmune'],
  palsy: ['palsy', 'palsyImmune'],
  levitate: ['levitate', 'levitateImmune'],
  silence: ['silence', 'silenceImmune'],
  teleport: ['teleport', 'teleportImmune']
});

const DEFAULT_MOVE_MULTIPLIER = 0.5;
const DEFAULT_MAX_FRAMES = 6 * 60 * FPS;

// ---------------------------------------------------------------------------
// Time parsing / formatting (100% compatible with ArkTimelinePlanner core.js)
// ---------------------------------------------------------------------------
function pad2(n) { return String(n).padStart(2, '0'); }
function num(v, fallback) { const n = Number(v); return Number.isFinite(n) ? n : (fallback == null ? 0 : fallback); }

/** Parse a human time into an integer number of frames. Invalid input returns null. */
function parseTimeInput(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.round(value * FPS);
  }
  const s = String(value == null ? '' : value).trim().toLowerCase()
    .replace(/\s+/g, '').replace(/：/g, ':').replace(/秒/g, 's').replace(/帧/g, 'f');
  if (!s) return null;
  let m;
  if ((m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(s))) {
    const mm = Number(m[1]), ss = Number(m[2]), ff = Number(m[3]);
    if (ss > 59 || ff >= FPS) return null;
    return (mm * 60 + ss) * FPS + ff;
  }
  if ((m = /^(\d+):(\d{1,2})$/.exec(s))) {
    const sec = Number(m[1]), ff = Number(m[2]);
    if (ff >= FPS) return null;
    return sec * FPS + ff;
  }
  if ((m = /^(\d+)s(?:(\d{1,2})f)?$/.exec(s))) {
    const ff = m[2] == null ? 0 : Number(m[2]);
    if (ff >= FPS) return null;
    return Number(m[1]) * FPS + ff;
  }
  if ((m = /^(\d+)f$/.exec(s))) return Number(m[1]);
  if ((m = /^(\d+(?:\.\d+)?)$/.exec(s))) return Math.round(Number(m[1]) * FPS);
  return null;
}

/** Editable sec:ff form, e.g. 750 -> "25:00". */
function formatInputFrames(frames) {
  const f = Math.max(0, Math.round(num(frames, 0)));
  return `${Math.floor(f / FPS)}:${pad2(f % FPS)}`;
}
/** Compact Chinese display, e.g. 183 -> "6秒03帧". */
function formatCompact(frames) {
  const f = Math.max(0, Math.round(num(frames, 0)));
  return `${Math.floor(f / FPS)}秒${pad2(f % FPS)}帧`;
}
/** Clock display mm:ss:ff, e.g. 183 -> "00:06:03". */
function formatClock(frames) {
  const f = Math.max(0, Math.round(num(frames, 0)));
  return `${pad2(Math.floor(f / 1800))}:${pad2(Math.floor(f / FPS) % 60)}:${pad2(f % FPS)}`;
}
/** Chinese spoken display, e.g. 183 -> "6秒03帧". */
function formatSpoken(frames) {
  const f = Math.max(0, Math.round(num(frames, 0)));
  return `${Math.floor(f / FPS)}秒${pad2(f % FPS)}帧`;
}

function secondsToFrames(sec) {
  return Math.round(num(sec, 0) * FPS);
}

module.exports = {
  FPS,
  clamp,
  roundHalfToEven,
  calcAttackIntervalFrames,
  scaleWindupFrames,
  PROFESSION,
  PROFESSION_ALL,
  BUILDABLE_MASK,
  professionBit,
  parseProfessionMask,
  parseBuildableMask,
  positionBit,
  ELEMENT_THRESHOLDS,
  elementThreshold,
  ELEMENT_EFFECTS,
  CONTROL_STATUSES,
  MOVE_STOP_STATUSES,
  ATTACK_STOP_STATUSES,
  DEFAULT_SUPPRESSION_STATUSES,
  SLUGGISH_MOVE_FACTOR,
  IMMUNITY_KEYS,
  DEFAULT_MOVE_MULTIPLIER,
  DEFAULT_MAX_FRAMES,
  parseTimeInput,
  formatInputFrames,
  formatCompact,
  formatClock,
  formatSpoken,
  secondsToFrames
};
