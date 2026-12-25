'use strict';
/**
 * Strict unidirectional 30 FPS forward simulator (f = 0 .. F_max).
 *
 * NO backward time deduction: every intent is evaluated forward at frame f via
 * a lookahead compiler (ETA / predicted span end / SP projection), so there is
 * no F <-> F+1 causal oscillation.
 *
 * Fixes the 3 legacy ArkTimelinePlanner core.js bugs:
 *   1. deploys at f = 0 deduct DP (legacy recovery/spend loop started at f = 1)
 *   2. 2nd / 3rd+ redeploy cost escalation (x1.5 floor / x2) + retreat refund
 *   3. duration <= 0 skills: permanent, power-strike, multi-charge, manual cancel
 *
 * Implementation note: all per-run state lives in one fixed-shape state object
 * `S` consumed by module-level functions (no per-call closures), which keeps V8
 * call targets and object maps stable -> a typical 3-minute playbook runs in
 * well under 2 ms.
 *
 * Playbook schema (all JSON):
 * {
 *   id, name,
 *   stage: { stageId, options: { initialCost, maxCost, costIncreaseTime, moveMultiplier }, runes: [], forbiddenTiles: [[x,y]] },
 *   maxFrames?,
 *   operators: [{ unitId, presetId? | stats? | operatorRecord?, build?, skill?, tile: [x,y], rangeTiles, damageType, windupFrames,
 *                 baselineAspd, canAttackSleeping, attackMode, elementOnHit, auras, liberator, dpOnKill, fullRefundOnRetreat,
 *                 incomingHitIntervalFrames }],
 *   squad?: [{ charId, profession, skillIndex, moduleId, ... }]   // roster-pack shape, used when operators is absent
 *   enemies: [{ id, enemyId, name, level, attributes, immunities, motion, spawnFrame, fragmentStartFrame?, route, phases?, waveId? }],
 *   actions: [{ id, unitId, action: 'deploy'|'skill'|'retreat'|'cancel_skill', intent: { kind, ... }, params?, optional? }],
 *   objectives: { kills: [{ enemyId, byFrame }], controlWindows: [{ enemyId, startFrame, endFrame, statuses?, label?, countBlockAsControl? }], allowLeaks? }
 * }
 * options: { maxFrames?, runFullHorizon?, overridesByCharId?: { [charId]: OperatorBuild }, costDeltaByCharId?: { [charId]: int } }
 */

const C = require('./constants');
const P = require('./primitives');
const PC = require('./primitive_catalog');
const { applyRunesToStage, applyRunesToOperator, applyRunesToEnemy, computeRedeployCost } = require('./rune_engine');
const presets = require('./presets');
const { resolveOperatorStats } = require('./stat_solver');

const { FPS, calcAttackIntervalFrames, scaleWindupFrames, SLUGGISH_MOVE_FACTOR } = C;
const { SKILL_KIND, SP_KIND } = P;

const now = (typeof performance !== 'undefined' && performance.now) ? () => performance.now() : () => Date.now();
const EPS = 1e-9;

// ===========================================================================
// Route compilation & static ETA
// ===========================================================================
function toPos(p) {
  if (!p) return null;
  if (Array.isArray(p)) return [Number(p[0]), Number(p[1])];
  if (p.col != null || p.row != null) return [Number(p.col || 0), Number(p.row || 0)];
  if (p.x != null || p.y != null) return [Number(p.x || 0), Number(p.y || 0)];
  return null;
}

const MOVE_TYPES = new Set(['MOVE', 'PATROL_MOVE', 0]);

/** Normalize a route: { start:[x,y], cps:[{ type, pos?, frames? }] } (endPosition appended as final MOVE). */
function compileRoute(route) {
  const r = route || {};
  const start = toPos(r.startPosition || r.start || r.startPos) || [0, 0];
  const cps = [];
  for (const cp of (r.checkpoints || [])) {
    const type = MOVE_TYPES.has(cp.type) ? 'MOVE' : String(cp.type || 'MOVE');
    const pos = toPos(cp.position || cp.pos);
    const frames = cp.frames != null ? Math.round(cp.frames) : Math.round(Number(cp.time || 0) * FPS);
    cps.push({ type, pos, frames });
  }
  const end = toPos(r.endPosition || r.end || r.endPos);
  if (end) cps.push({ type: 'MOVE', pos: end, frames: 0 });
  return { start, cps, motion: r.motionMode || r.motion || 'WALK' };
}

function framesToCover(d, step) {
  if (d <= EPS) return 0;
  return Math.ceil(d / step - EPS);
}

function dist2(a, b) { const dx = a[0] - b[0], dy = a[1] - b[1]; return Math.sqrt(dx * dx + dy * dy); }

/** Distance from point p to segment ab and the along-distance of its projection. */
function pointSegment(p, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy;
  let t = len2 > 0 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / len2 : 0;
  t = t < 0 ? 0 : (t > 1 ? 1 : t);
  const qx = a[0] + vx * t, qy = a[1] + vy * t;
  const dx = p[0] - qx, dy = p[1] - qy;
  return { d: Math.sqrt(dx * dx + dy * dy), along: Math.sqrt(len2) * t };
}

/**
 * Static timeline of a route relative to spawn (frame 0), mirroring the
 * per-frame motion model exactly: effective speed = moveSpeed * moveMultiplier
 * tiles/s; the spawn frame stands still; WAIT_CURRENT_FRAGMENT_TIME is absolute.
 */
function compileRouteTimeline(route, moveSpeed, moveMultiplier) {
  const rc = route && route.cps ? route : compileRoute(route);
  const mult = moveMultiplier == null ? 0.5 : Number(moveMultiplier);
  const step = Number(moveSpeed) * mult / FPS;
  let t = 0;
  let pos = rc.start.slice();
  const arrivals = [];
  for (const cp of rc.cps) {
    if (cp.type === 'MOVE' && cp.pos) {
      const d = dist2(pos, cp.pos);
      t += step > 0 ? framesToCover(d, step) : Infinity;
      pos = cp.pos.slice();
    } else if (cp.type === 'WAIT_FOR_SECONDS') {
      t += cp.frames;
    } else if (cp.type === 'WAIT_CURRENT_FRAGMENT_TIME' || cp.type === 'WAIT_CURRENT_WAVE_TIME') {
      t = Math.max(t, cp.frames);
    } else if (cp.type === 'APPEAR_AT_POS' && cp.pos) {
      pos = cp.pos.slice();
    }
    arrivals.push({ type: cp.type, frame: t, pos: pos.slice() });
  }
  return { totalFrames: t, arrivals, stepTilesPerFrame: step };
}

/** Total route frames from spawn. moveSpeed 1.0 * 0.5 => 0.5 tile/s => 60 frames/tile. */
function computeRouteEtaFrames(route, moveSpeed, moveMultiplier) {
  return compileRouteTimeline(route, moveSpeed, moveMultiplier == null ? 0.5 : moveMultiplier).totalFrames;
}

/** Static ETA (from spawn) to first reach `tile` along the route; Infinity if never. */
function staticEtaToTile(rc, tile, step) {
  let t = 0;
  let pos = rc.start;
  if (dist2(pos, tile) <= 0.5 + EPS) return 0;
  for (const cp of rc.cps) {
    if (cp.type === 'MOVE' && cp.pos) {
      const ps = pointSegment(tile, pos, cp.pos);
      if (ps.d <= 0.5 + EPS) return t + framesToCover(ps.along, step);
      t += framesToCover(dist2(pos, cp.pos), step);
      pos = cp.pos;
    } else if (cp.type === 'WAIT_FOR_SECONDS') t += cp.frames;
    else if (cp.type === 'WAIT_CURRENT_FRAGMENT_TIME' || cp.type === 'WAIT_CURRENT_WAVE_TIME') t = Math.max(t, cp.frames);
    else if (cp.type === 'APPEAR_AT_POS' && cp.pos) pos = cp.pos;
  }
  return Infinity;
}

// ===========================================================================
// Entity construction (fixed object shapes)
// ===========================================================================
function num(v, fb) { const n = Number(v); return Number.isFinite(n) ? n : fb; }
/** Empty array already in PACKED_ELEMENTS kind (avoids per-run elements-kind transitions). */
function objArray() { const a = [null]; a.length = 0; return a; }

function makeStatuses() {
  return { sleep: -1, root: -1, stun: -1, frozen: -1, attract: -1, sluggish: -1, tremble: -1, palsy: -1, levitate: -1, silence: -1 };
}

function computeRouteLength(rc) {
  let len = 0;
  let pos = rc.start;
  for (let i = 0; i < rc.cps.length; i++) {
    const cp = rc.cps[i];
    if (cp.type === 'MOVE' && cp.pos) {
      len += dist2(pos, cp.pos);
      pos = cp.pos;
    } else if (cp.type === 'APPEAR_AT_POS' && cp.pos) {
      pos = cp.pos;
    }
  }
  return len;
}

function buildEnemy(def, idx, runes, moveMultiplier) {
  const withRunes = applyRunesToEnemy(Object.assign({}, def, { attributes: Object.assign({}, def.attributes || {}) }), runes);
  const attrs = withRunes.attributes;
  const rc = compileRoute(def.route);
  const phases = Array.isArray(def.phases) && def.phases.length
    ? def.phases.map((p, i) => Object.assign({}, p, {
      maxHp: num(p.maxHp != null ? p.maxHp : (i === 0 ? attrs.maxHp : (p.attributes && p.attributes.maxHp)), attrs.maxHp || 1),
      attributes: p.attributes ? applyRunesToEnemy({ enemyId: def.enemyId, attributes: p.attributes }, runes).attributes : null
    }))
    : [{ maxHp: num(attrs.maxHp, 1), invulnFrames: 0, attributes: null }];
  // max_hp runes also scale explicit phase HP
  const hpMul = num(attrs.maxHp, 0) && num(def.attributes && def.attributes.maxHp, 0) ? attrs.maxHp / def.attributes.maxHp : 1;
  if (Array.isArray(def.phases) && def.phases.length && hpMul !== 1) for (const p of phases) p.maxHp *= hpMul;
  const moveSpeed = num(attrs.moveSpeed, 1);
  const vol = num(attrs.blockVolume, 1);
  return {
    id: def.id || def.instanceId || `${def.enemyId || 'enemy'}#${idx + 1}`,
    enemyId: def.enemyId || def.id,
    name: def.name || def.nameZh || def.enemyId || def.id,
    level: String(def.level || def.enemyLevel || 'NORMAL').toUpperCase(),
    waveId: def.waveId || null,
    attrs: Object.assign({}, attrs),
    immunities: Object.assign({}, def.immunities || {}),
    talentBlackboard: withRunes.talentBlackboard,
    motion: def.motion || rc.motion || 'WALK',
    rc,
    step: moveSpeed * moveMultiplier / FPS,
    volume: vol > 0 ? vol : 1,
    spawnFrame: Math.max(0, Math.round(num(def.spawnFrame, 0))),
    fragmentStart: Math.round(num(def.fragmentStartFrame, num(def.spawnFrame, 0))),
    spawned: false, alive: true, leaked: false, hidden: false,
    stealth: !!(def.stealth || (def.combatMeta && def.combatMeta.stealth)),
    stealthRevealedUntil: -1,
    pos: rc.start.slice(), cpIndex: 0, waitUntil: -1,
    statuses: makeStatuses(), palsyStacks: 0,
    phases, phaseIndex: 0, pendingPhase: null, invulnUntil: -1,
    maxHp: phases[0].maxHp, hp: phases[0].maxHp,
    ep: {}, impair: null, resShredUntil: null, resShredFlat: 0, weakenUntil: -1, debuffs: null,
    blockedBy: null, blocker: null, mark: null, progress: 0, totalRouteDist: computeRouteLength(rc), _score: 0,
    attackReadyFrame: 0, noDpOnKill: !!def.noDpOnKill,
    killFrame: null, leakFrame: null,
    overflowDiscarded: 0, damageBlockedByInvuln: 0, damageTaken: 0, teleports: 0, lastTeleportFrame: -1, bursts: 0,
    burstLog: null, phaseHistory: null,
    absorbedFrames: 0, barrierOvershootFrames: 0
  };
}

function resolveUnitEntry(entry) {
  if (entry.presetId) return presets.expandOperatorEntry(entry);
  return entry;
}

function professionName(p) {
  if (typeof p !== 'number') return p;
  for (const [k, v] of Object.entries(C.PROFESSION)) if (v === p) return k;
  return 'WARRIOR';
}

/** roster-pack compatibility: playbook.squad[] = { charId, profession, role?, skillIndex, moduleId, tile?, cost? } */
function squadToEntry(s, i) {
  const id = s.unitId || s.charId || `U${i + 1}`;
  if (s.charId && presets.getPreset(s.charId)) {
    const build = Object.assign({}, s.build || {});
    if (s.skillIndex != null) build.skillIndex = s.skillIndex;
    if (s.moduleId != null) build.moduleId = s.moduleId;
    return Object.assign({}, s, { unitId: id, presetId: s.charId, build });
  }
  if (s.stats || s.operatorRecord) return Object.assign({ unitId: id }, s);
  const prof = professionName(s.profession) || 'WARRIOR';
  return Object.assign({ unitId: id, attackMode: s.attackMode || 'NONE' }, s, {
    stats: {
      charId: s.charId || id, nameZh: s.nameZh || s.charId || id, profession: prof, subProfessionId: s.subProfessionId || '',
      position: s.position || (['SNIPER', 'CASTER', 'MEDIC', 'SUPPORT'].includes(prof) ? 'RANGED' : 'MELEE'),
      maxHp: 2000, atk: Number(s.atk || 500), def: 200, magicResistance: 0, cost: Number(s.cost != null ? s.cost : 10), blockCnt: Number(s.blockCnt || 1),
      baseAttackTime: 1.2, attackSpeed: 100, respawnTime: Number(s.respawnTime || 70), spType: 'INCREASE_WITH_TIME', skillType: 'MANUAL',
      spInit: 0, spCost: 30, durationSec: 20, maxChargeTime: 1, factions: {}, trait: {}
    }
  });
}

/** Operator entries with roster-pack overrides (options.overridesByCharId re-resolves preset / operatorRecord stats). */
function normalizeOperatorEntries(pb, opts) {
  const list = Array.isArray(pb.operators) && pb.operators.length ? pb.operators : (Array.isArray(pb.squad) ? pb.squad.map(squadToEntry) : []);
  const ov = opts.overridesByCharId || null;
  return list.map((e0) => {
    const card = e0.presetId ? presets.getPreset(e0.presetId) : null;
    const charId = e0.charId || (e0.stats && e0.stats.charId) || (card && card.charId) || (e0.operatorRecord && (e0.operatorRecord.charId || e0.operatorRecord.char_id));
    let e = e0;
    if (ov && charId && ov[charId]) {
      e = Object.assign({}, e0, { build: Object.assign({}, e0.build || {}, ov[charId]) });
      if (e.presetId || e.operatorRecord) e.stats = undefined;
    }
    if (e.operatorRecord && !e.stats) {
      const build = Object.assign({}, e.build || {});
      if (e.skillIndex != null && build.skillIndex == null) build.skillIndex = e.skillIndex;
      e = Object.assign({}, e, { stats: resolveOperatorStats(e.operatorRecord, build) });
    }
    return e;
  });
}

function buildUnit(entry0, idx, runes, opts) {
  const entry = resolveUnitEntry(entry0);
  const stats0 = entry.stats || {};
  const stats = applyRunesToOperator(stats0, runes, 0);
  const selfCostDelta = num(entry.selfCostDelta, 0);
  const costDelta = (opts && opts.costDeltaByCharId && stats0.charId ? Number(opts.costDeltaByCharId[stats0.charId] || 0) : 0) + selfCostDelta;
  if (costDelta) { stats.baseDeployCost = Math.max(0, stats.baseDeployCost + costDelta); stats.cost = stats.baseDeployCost; }
  const skill = Object.assign({
    spType: stats0.spType, skillType: stats0.skillType, spInit: stats0.spInit, spCost: stats0.spCost,
    durationSec: stats0.durationSec, maxChargeTime: stats0.maxChargeTime, blackboard: stats0.skillBlackboard
  }, entry.skill || {});
  const mods = skill.mods || {};
  const trait = stats0.trait || {};
  const isLib = entry.liberator != null ? !!entry.liberator : (stats0.subProfessionId === 'librator' && trait.max_stack_cnt != null);
  const position = stats0.position || entry.position || 'MELEE';
  const rawEffects = Array.isArray(skill.effects) ? skill.effects : null;
  let effects = rawEffects || [];
  if (rawEffects && rawEffects.length) {
    let needsNorm = false;
    for (let ei = 0; ei < rawEffects.length; ei++) {
      const ef = rawEffects[ei];
      if (!ef || (!ef._normPrim && !PC.PRIMITIVE_SPECS[ef.primitive])) { needsNorm = true; break; }
    }
    if (needsNorm) effects = rawEffects.map((ef) => PC.normalizePrimitiveEffect(ef)).filter(Boolean);
  }
  const rawTalent = Array.isArray(entry.talentEffects) ? entry.talentEffects : null;
  let talentEffects = rawTalent || [];
  if (rawTalent && rawTalent.length) {
    let needsNormT = false;
    for (let ti = 0; ti < rawTalent.length; ti++) {
      const ef = rawTalent[ti];
      if (!ef || (!ef._normPrim && !PC.PRIMITIVE_SPECS[ef.primitive])) { needsNormT = true; break; }
    }
    if (needsNormT) talentEffects = rawTalent.map((ef) => PC.normalizePrimitiveEffect(ef)).filter(Boolean);
  }
  // Honor AMMO_COUNT / REDEPLOY_MOD / STEALTH_REVEAL declaratively without per-run array allocations
  let respawnSec = num(stats.respawnTime, 70);
  let retreatRefundRatio = null;
  let fullRefundOnRetreat = entry.fullRefundOnRetreat != null ? !!entry.fullRefundOnRetreat : stats0.subProfessionId === 'charger';
  let passiveRevealEf = null;
  for (let ei = 0; ei < effects.length; ei++) {
    const ef = effects[ei];
    const p = ef.primitive;
    if (p === 'AMMO_COUNT' && !skill.ammo && !skill.ammoMax) {
      const am = Number(ef.ammo != null ? ef.ammo : (ef.params && ef.params.ammo));
      if (am > 0) skill.ammo = Math.trunc(am);
    } else if (p === 'REDEPLOY_MOD') {
      const rm = Number(ef.respawnMul != null ? ef.respawnMul : (ef.params && ef.params.respawnMul));
      const rd = Number(ef.respawnDeltaSec != null ? ef.respawnDeltaSec : (ef.params && ef.params.respawnDeltaSec));
      const rr = Number(ef.retreatRefundRatio != null ? ef.retreatRefundRatio : (ef.params && ef.params.retreatRefundRatio));
      if (rm > 0) respawnSec *= rm;
      if (Number.isFinite(rd)) respawnSec = Math.max(1, respawnSec + rd);
      if (rr > 0) retreatRefundRatio = rr;
      if (ef.fullRefundOnRetreat || (ef.params && ef.params.fullRefundOnRetreat)) fullRefundOnRetreat = true;
    } else if (p === 'STEALTH_REVEAL' && (ef.always || ef.on === 'passive')) {
      passiveRevealEf = ef;
    }
  }
  for (let ti = 0; ti < talentEffects.length; ti++) {
    const ef = talentEffects[ti];
    const p = ef.primitive;
    if (p === 'REDEPLOY_MOD') {
      const rm = Number(ef.respawnMul != null ? ef.respawnMul : (ef.params && ef.params.respawnMul));
      const rd = Number(ef.respawnDeltaSec != null ? ef.respawnDeltaSec : (ef.params && ef.params.respawnDeltaSec));
      const rr = Number(ef.retreatRefundRatio != null ? ef.retreatRefundRatio : (ef.params && ef.params.retreatRefundRatio));
      if (rm > 0) respawnSec *= rm;
      if (Number.isFinite(rd)) respawnSec = Math.max(1, respawnSec + rd);
      if (rr > 0) retreatRefundRatio = rr;
      if (ef.fullRefundOnRetreat || (ef.params && ef.params.fullRefundOnRetreat)) fullRefundOnRetreat = true;
    } else if (p === 'STEALTH_REVEAL' && (ef.always || ef.on === 'passive')) {
      passiveRevealEf = ef;
    }
  }
  return {
    id: entry.unitId || entry.id || stats0.charId || `U${idx + 1}`,
    charId: stats0.charId || entry.charId || null,
    nameZh: stats0.nameZh || entry.nameZh || '',
    profession: String(stats0.profession || entry.profession || '').toUpperCase(),
    subProfessionId: stats0.subProfessionId || entry.subProfessionId || '',
    position,
    isMelee: position === 'MELEE',
    isToken: String(stats0.profession || '').toUpperCase() === 'TOKEN',
    factions: stats0.factions || entry.factions || {},
    stats,
    atk0: num(stats.atk, 0),
    aspd0: num(stats.attackSpeed, 100),
    bat0: num(stats.baseAttackTime, 1),
    block0: num(stats.blockCnt, 1),
    baseDeployCost: stats.baseDeployCost,
    respawnFrames: Math.round(respawnSec * FPS),
    retreatRefundRatio,
    tile: toPos(entry.tile) || [0, 0],
    rangeTiles: num(entry.rangeTiles, position === 'MELEE' ? 1 : 3),
    damageType: entry.damageType || 'PHYSICAL',
    windupFrames: Math.max(0, Math.round(num(entry.windupFrames, 0))),
    baselineAspd: num(entry.baselineAspd, 100),
    canAttackSleeping: !!entry.canAttackSleeping,
    attackMode: entry.attackMode || 'NORMAL',
    attacks: (entry.attackMode || 'NORMAL') !== 'NONE',
    elementOnHit: entry.elementOnHit || null,
    sleepDotAtkScale: num(entry.sleepDotAtkScale, 0),
    auras: entry.auras || [],
    liberator: isLib ? { atk: num(trait.atk, num(entry.liberatorAtk, 2)), maxStack: num(trait.max_stack_cnt, 40) } : null,
    dpOnKill: num(entry.dpOnKill, stats0.subProfessionId === 'charger' ? 1 : 0),
    fullRefundOnRetreat,
    revealsStealth: Boolean(entry.revealsStealth || passiveRevealEf),
    revealRadius: passiveRevealEf && passiveRevealEf.radius != null ? Number(passiveRevealEf.radius) : null,
    incomingHitIntervalFrames: Math.max(0, Math.round(num(entry.incomingHitIntervalFrames, 0))),
    deployDelayFrames: Math.max(0, Math.round(num(skill.deployDelayFrames, 0))),
    skill, mods, effects, talentEffects,
    hasHitEffects: effects.some((ef) => (ef.on || 'activate') !== 'activate'),
    modAtkPct: num(mods.atkPct, 0),
    modStrikeAtkPct: num(mods.strikeAtkPct, 0),
    modAspd: num(mods.aspd, 0),
    modBatOverride: mods.batOverride != null ? Number(mods.batOverride) : -1,
    modBatDelta: num(mods.batDelta, 0),
    modBlockDelta: num(mods.blockDelta, 0),
    modNoAttack: !!mods.noAttack,
    modAtkScale: mods.atkScale != null ? Number(mods.atkScale) : -1,
    modElementScale: num(mods.elementScale, 1),
    modDamageType: mods.damageType || null,
    maxTargetsSkill: Math.max(1, num(mods.maxTargets, 1)),
    ext: {
      modRangeTiles: mods.rangeTiles != null ? Number(mods.rangeTiles) : -1,
      modResShredFlat: num(mods.resShredFlat, 0),
      modMeleeBlock: !!mods.meleeBlock,
      skillBlockTile: toPos(entry.skillBlockTile) || null,
      passiveResShredFlat: num(entry.passiveResShredFlat, 0),
      dpFloor: num(entry.dpFloor, 0),
      nextDeployCostDelta: num(entry.nextDeployCostDelta, 0),
      chargesSpOnHeal: !!entry.chargesSpOnHeal,
      healSpReadyFrame: 0,
      palsyElementalScale: num(entry.palsyElementalScale, 0),
      modPalsyElementalScale: num(mods.palsyElementalScale, 0),
      modPalsyChainTargets: num(mods.palsyChainTargets, 0),
      skillOnAllySkillPalsy: num(mods.onAllySkillPalsy, 0),
      s3AllyTriggerCount: 0,
      spRateScale: 1,
      blockPos: toPos(entry.tile) || [0, 0]
    },
    rt: P.createSkillRuntime(skill),
    deployed: false, deployCount: 0, paidCost: 0, respawnReadyFrame: 0, deployFrame: -1,
    attackReadyFrame: 0, pendingHitFrame: -1, pendingCount: 0, targets: objArray(),
    hits: 0, hitsSinceDeploy: 0,
    auraAspd: 0, auraAtkPct: 0, auraHpPct: 0, spEveryFrames: 0, spAmount: 0,
    blockedVolume: 0, friendlyControl: null, libStart: -1,
    dpGen: null, sow: null, sowBonusActive: false, sowBonusAtk: 0, sowBonusAspd: 0,
    cancelAt: -1, activeActionId: null, hitCounter: 0,
    dpProduced: 0, dpSpent: 0, controlledAllies: objArray(),
    scanSkipUntil: 0, scanEpoch: -1, minGap: Infinity, pendingSkillCount: 0
  };
}

// ===========================================================================
// Bookkeeping
// ===========================================================================
function snapshot(S, frame) {
  return {
    frame,
    clock: C.formatClock(frame),
    dp: S.dp,
    units: S.units.map((u) => {
      const fr = u.deployed ? P.framesUntilReady(u.rt, frame) : -1;
      return {
        unitId: u.id,
        deployed: u.deployed,
        sp: Math.floor(u.rt.spU / FPS),
        spCost: u.rt.spCostU / FPS,
        charges: u.rt.charges,
        skillActive: u.rt.active,
        skillRemainingFrames: u.rt.active && Number.isFinite(u.rt.endFrame) ? u.rt.endFrame - frame : (u.rt.active ? -1 : 0),
        framesUntilSkillReady: Number.isFinite(fr) ? fr : -1,
        redeployRemainingFrames: Math.max(0, u.respawnReadyFrame - frame),
        nextDeployCost: computeRedeployCost(u.baseDeployCost, u.deployCount)
      };
    }),
    enemies: S.enemies.filter((e) => e.spawned && e.alive && !e.leaked).slice(0, 16).map((e) => ({
      id: e.id, enemyId: e.enemyId, level: e.level,
      hp: Math.round(e.hp), maxHp: Math.round(e.maxHp), hpPct: Math.round(1000 * e.hp / Math.max(1, e.maxHp)) / 10,
      phase: e.phaseIndex, ep: Object.fromEntries(Object.entries(e.ep || {}).map(([k, v]) => [k, Math.round(v)])),
      epThreshold: C.elementThreshold(e.level),
      pos: [Math.round(e.pos[0] * 100) / 100, Math.round(e.pos[1] * 100) / 100],
      statuses: Object.keys(e.statuses).filter((s) => e.statuses[s] > frame)
    }))
  };
}

function violate(S, v) {
  const entry = Object.assign({ frame: S.f, severity: 'error' }, v);
  S.violations.push(entry);
  if (entry.severity === 'error' && !S.failureFrameSnapshot) S.failureFrameSnapshot = Object.assign(snapshot(S, S.f), { violation: entry });
  return entry;
}

function immuneConflict(S, unit, e, primitive, immunity) {
  const key = unit.id + '|' + e.id + '|' + immunity;
  if (S.immuneSeen.has(key)) return;
  S.immuneSeen.add(key);
  const c = { frame: S.f, unitId: unit.id, charId: unit.charId, enemyId: e.id, enemyKey: e.enemyId, primitive, immunity, severity: 'error', detail: `${e.name} is ${immunity}-immune: ${unit.nameZh || unit.id} ${primitive} has no effect` };
  S.immuneConflicts.push(c);
  if (!S.failureFrameSnapshot) S.failureFrameSnapshot = Object.assign(snapshot(S, S.f), { violation: Object.assign({ type: 'IMMUNE_CONFLICT' }, c) });
}

function setDp(S, v) {
  S.dp = Math.min(S.maxCost, v);
  const curve = S.dpCurve;
  const last = curve[curve.length - 1];
  if (last.frame === S.f) last.dp = S.dp; else curve.push({ frame: S.f, dp: S.dp });
}

function timeline(S, entry) { entry.frame = S.f; S.compiledTimeline.push(entry); }

function refreshDeployed(S) {
  const d = S.deployed;
  const m = S.meleeDeployed;
  const sd = S.sleepDotUnits;
  d.length = 0; m.length = 0; sd.length = 0;
  for (let i = 0; i < S.units.length; i++) {
    const u = S.units[i];
    if (!u.deployed) continue;
    d.push(u);
    if (u.isMelee || u.ext.modMeleeBlock) m.push(u);
    if (u.sleepDotAtkScale > 0) sd.push(u);
  }
}

function compactActive(S) {
  const a = S.active;
  let w = 0;
  for (let i = 0; i < a.length; i++) { const e = a[i]; if (e.alive && !e.leaked) a[w++] = e; }
  a.length = w;
  S.activeDirty = false;
}

// ===========================================================================
// Unit derived values
// ===========================================================================
function isFc(u, f) { const fc = u.friendlyControl; return fc !== null && fc.until > f; }

function unitAtk(S, u) {
  const rt = u.rt;
  let p = u.auraAtkPct;
  if (rt.active) p += rt.kind === SKILL_KIND.POWER_STRIKE ? u.modStrikeAtkPct : u.modAtkPct;
  if (u.liberator !== null && u.libStart >= 0) {
    const stacks = Math.min(u.liberator.maxStack, Math.floor((S.f - u.libStart) / FPS));
    p += u.liberator.atk * stacks / u.liberator.maxStack;
  }
  if (u.sowBonusActive) p += u.sowBonusAtk;
  return u.atk0 * (1 + p);
}
function unitAspd(u) {
  let a = u.aspd0 + u.auraAspd;
  if (u.rt.active) a += u.modAspd;
  if (u.sowBonusActive) a += u.sowBonusAspd;
  return a;
}
function unitBat(u) {
  if (u.rt.active) return u.modBatOverride >= 0 ? u.modBatOverride : u.bat0 + u.modBatDelta;
  return u.bat0;
}
function unitBlock(S, u) {
  if (!u.deployed) return 0;
  if (!u.isMelee && !(u.ext.modMeleeBlock && u.rt.active)) return 0;
  if (isFc(u, S.f)) return 0;
  if (u.liberator !== null && !u.rt.active) return 0;
  const b = u.block0 + (u.rt.active ? u.modBlockDelta : 0);
  return b > 0 ? b : 0;
}
function unitCanAttack(S, u) {
  if (!u.attacks) return false;
  if (isFc(u, S.f)) return false;
  const active = u.rt.active;
  if (u.liberator !== null && !active) return false;
  if (active && u.modNoAttack) return false;
  if (u.attackMode === 'SKILL_ONLY' && !active) return false;
  return true;
}

function unitRange(u) {
  return (u.rt.active && u.ext.modRangeTiles > 0) ? u.ext.modRangeTiles : u.rangeTiles;
}

function inRange(u, e, radius) {
  const r = (radius == null ? unitRange(u) : radius) + 0.5;
  const dx = e.pos[0] - u.tile[0], dy = e.pos[1] - u.tile[1];
  return dx * dx + dy * dy <= r * r + EPS;
}

/** Fill u.targets with up to k targets: blocked-by-me first, then furthest route progress. */
function acquireTargets(S, u, k, radius) {
  const out = u.targets; out.length = 0;
  const r0 = (radius == null ? unitRange(u) : radius) + 0.5;
  const r2 = r0 * r0 + EPS;
  const f = S.f;
  const active = S.active;
  let minGap = Infinity;
  const tx = u.tile[0], ty = u.tile[1];
  for (let i = 0; i < active.length; i++) {
    const e = active[i];
    const dx = e.pos[0] - tx, dy = e.pos[1] - ty;
    const d2 = dx * dx + dy * dy;
    if (d2 > r2) { if (!e.hidden) { const gap = Math.sqrt(d2) - r0; if (gap < minGap) minGap = gap; } continue; }
    minGap = 0;
    if (!e.alive || e.leaked || e.hidden) continue;
    if (e.stealth && !e.blocker && !(e.stealthRevealedUntil > f)) {
      let revealed = u.revealsStealth && (u.revealRadius == null || d2 <= (u.revealRadius + 0.5) * (u.revealRadius + 0.5) + EPS);
      if (!revealed) {
        for (let ri = 0; ri < S.deployed.length; ri++) {
          const ally = S.deployed[ri];
          if (!ally.revealsStealth) continue;
          const rr = (ally.revealRadius != null ? ally.revealRadius : ally.rangeTiles) + 0.5;
          const rdx = e.pos[0] - ally.tile[0], rdy = e.pos[1] - ally.tile[1];
          if (rdx * rdx + rdy * rdy <= rr * rr + EPS) { revealed = true; break; }
        }
      }
      if (!revealed) continue;
    }
    if (!u.canAttackSleeping && e.statuses.sleep > f) continue;
    const rem = Math.max(0, e.totalRouteDist - e.progress);
    const score = (e.blocker === u ? 1e9 : 0) - rem;
    e._score = score;
    if (out.length < k) out.push(e);
    else {
      let minI = 0;
      for (let j = 1; j < out.length; j++) if (out[j]._score < out[minI]._score) minI = j;
      if (out[minI]._score < score) out[minI] = e;
    }
  }
  u.minGap = minGap;
  return out.length;
}

function releaseBlock(S, e) {
  const b = e.blocker;
  if (b === null) return;
  b.blockedVolume = Math.max(0, b.blockedVolume - e.volume);
  e.blocker = null;
  e.blockedBy = null;
  S.blockedCount--;
}

function dealDamage(S, u, e, dmg, source) {
  const r = P.applyDamage(e, dmg, S.f);
  if (r.killed) {
    S.activeDirty = true;
    if (u && u.dpOnKill && !e.noDpOnKill) { setDp(S, S.dp + u.dpOnKill); u.dpProduced += u.dpOnKill; }
    timeline(S, { action: 'enemy_killed', enemyId: e.id, unitId: u ? u.id : null, detail: source || 'hit' });
    releaseBlock(S, e);
  } else if (r.phaseBroken) {
    timeline(S, { action: 'boss_phase_break', enemyId: e.id, unitId: u ? u.id : null, detail: `phase ${e.phaseIndex} -> ${e.pendingPhase}, overflow discarded ${Math.round(r.discarded)}, invuln until ${e.invulnUntil}` });
    releaseBlock(S, e);
  }
  return r;
}

function triggerPalsyElementalSynergy(S, e) {
  if (!e || !e.alive || e.leaked || e.hidden || S.palsyUnits.length === 0) return;
  for (let i = 0; i < S.palsyUnits.length; i++) {
    const m = S.palsyUnits[i];
    if (!m.deployed || !e.alive) continue;
    const active = m.rt.active;
    const scale = (active && m.ext.modPalsyElementalScale > 0) ? m.ext.modPalsyElementalScale : m.ext.palsyElementalScale;
    if (!(scale > 0)) continue;
    const rawAtk = unitAtk(S, m) * scale;
    dealDamage(S, m, e, P.computeHitDamage(rawAtk, 'ELEMENT', e, S.f), 'palsy_element');
    // Mantra S3 chain bounce: jumps elemental damage to up to `modPalsyChainTargets` nearby enemies
    if (active && m.ext.modPalsyChainTargets > 0) {
      let bounced = 0;
      for (let j = 0; j < S.active.length && bounced < m.ext.modPalsyChainTargets; j++) {
        const other = S.active[j];
        if (other === e || !other.alive || other.leaked || other.hidden) continue;
        if (dist2(other.pos, e.pos) <= 2.5 + EPS) {
          dealDamage(S, m, other, P.computeHitDamage(rawAtk, 'ELEMENT', other, S.f), 'palsy_chain');
          bounced++;
        }
      }
    }
  }
}

function applyElement(S, u, e, element, amount) {
  const r = P.applyElementBuildup(e, element, amount, S.f);
  if (r.burst) {
    timeline(S, { action: 'element_burst', enemyId: e.id, unitId: u.id, detail: `${r.element} burst (threshold ${C.elementThreshold(e.level)})` });
    if (r.burstDamage > 0) dealDamage(S, u, e, r.burstDamage, 'element_burst');
    if (r.element === 'NERVOUS' && e.alive) triggerPalsyElementalSynergy(S, e);
  }
}

function applyEnemyControl(S, u, e, status, frames, a) {
  const r = P.applyControl(e, status, frames, S.f);
  if (r.immune) { immuneConflict(S, u, e, 'CONTROL_SPAN', status); return; }
  if (a && !(r.until <= a.controlSpanEnd)) a.controlSpanEnd = r.until;
  if (status === 'levitate') releaseBlock(S, e);
  if (status === 'palsy' && e.alive) triggerPalsyElementalSynergy(S, e);
}

// ===========================================================================
// Skills
// ===========================================================================
function applyActivationEffects(S, u, a) {
  const f = S.f;
  for (let i = 0; i < u.effects.length; i++) {
    const ef = u.effects[i];
    if ((ef.on || 'activate') !== 'activate') continue;
    const prim = ef.primitive;
    if (prim === 'CONTROL_SPAN' && (ef.side || 'enemy') === 'enemy') {
      const frames = Math.round(num(ef.durationSec, 0) * FPS);
      let n = 0; const max = num(ef.maxTargets, Infinity);
      for (const e of S.active) {
        if (n >= max) break;
        if (!e.alive || e.leaked || e.hidden || !inRange(u, e, ef.radius)) continue;
        applyEnemyControl(S, u, e, ef.status, frames, a); n++;
      }
    } else if (prim === 'CONTROL_SPAN' && ef.side === 'friendly') {
      const until = ef.tiedToSkill ? (u.rt.active ? u.rt.endFrame : f + 1) : f + Math.round(num(ef.durationSec, 0) * FPS);
      const list = Array.isArray(ef.targets) ? ef.targets.map((id) => S.unitById.get(id)).filter(Boolean)
        : S.deployed.filter((x) => (ef.includeSelf || x !== u) && dist2(x.tile, u.tile) <= num(ef.radius, u.rangeTiles) + 0.5 + EPS);
      for (const ally of list) {
        if (!ally.deployed) continue;
        P.applyFriendlyControl(ally, ef.status || 'sleep', until, u.id);
        u.controlledAllies.push(ally.id);
        ally.pendingHitFrame = -1;
        for (const e of S.active) if (e.blocker === ally) {
          releaseBlock(S, e);
          violate(S, { severity: 'warning', type: 'FRIENDLY_SLEEP_BLOCK_RELEASE', unitId: ally.id, enemyId: e.id, detail: `${ally.id} put to ${ef.status || 'sleep'} by ${u.id}: blockCnt -> 0, ${e.id} released` });
        }
        timeline(S, { action: 'friendly_control', unitId: ally.id, detail: `${ef.status || 'sleep'} by ${u.id} until ${Number.isFinite(until) ? until : 'skill end'}` });
      }
    } else if (prim === 'DISPLACE_TELEPORT' && ef.mode === 'PULL_TO_SELF') {
      const r = P.teleportPullToSelf({ enemies: S.active, tile: u.tile, radius: num(ef.radius, 1), f, effectiveBlock: unitBlock(S, u), alreadyBlockedVolume: u.blockedVolume });
      for (const id of r.immune) immuneConflict(S, u, S.enemyById.get(id), 'DISPLACE_TELEPORT', 'teleport');
      for (const id of r.pulled) { const e = S.enemyById.get(id); if (e.blocker !== null && e.blocker !== u) releaseBlock(S, e); }
      if (r.pulled.length) { S.geomEpoch++; timeline(S, { action: 'teleport_pull', unitId: u.id, actionId: a ? a.id : null, detail: `pulled ${r.pulled.join(',')}` }); }
      if (r.overflow) violate(S, { severity: 'warning', type: 'BLOCK_OVERFLOW', unitId: u.id, detail: `pulled volume ${r.volume} > blockCnt ${unitBlock(S, u)} (overflow ${r.overflowBy})`, overflowBy: r.overflowBy });
    } else if (prim === 'DISPLACE_TELEPORT' && ef.mode === 'SOW_RETURN') {
      const tiles = ((a && a.params.sowTiles) || ef.sowTiles || [u.tile]).map(toPos);
      if (u.sow === null) S.sowCount++;
      u.sow = { tiles, maxDistance: num(ef.maxDistance, 2), atk: num(ef.occupiedAtkPct, 0), aspd: num(ef.occupiedAspd, 0) };
    } else if (prim === 'ELEMENT_BUILDUP') {
      const k = acquireTargets(S, u, num(ef.maxTargets, 1), ef.radius);
      const hit = u.targets.slice(0, k);
      for (const e of hit) applyElement(S, u, e, ef.element, unitAtk(S, u) * num(ef.atkRatio, 0) + num(ef.flat, 0));
    } else if (prim === 'DAMAGE_HIT') {
      const k = acquireTargets(S, u, num(ef.maxTargets, 1), ef.radius);
      const atk = unitAtk(S, u) * num(ef.atkScale, 1);
      const hit = u.targets.slice(0, k);
      for (const e of hit) {
        dealDamage(S, u, e, P.computeHitDamage(atk, ef.damageType || u.damageType, e, f), 'skill_hit');
        if (ef.stunSec && e.alive) applyEnemyControl(S, u, e, 'stun', Math.round(ef.stunSec * FPS), a);
        if (ef.element && e.alive) applyElement(S, u, e, ef.element, atk * num(ef.elementRatio, 0));
      }
    } else if (prim === 'DP_GAIN') {
      if (ef.total && ef.overSec) {
        const interval = Math.max(1, Math.round(ef.overSec * FPS / ef.total));
        u.dpGen = { remaining: ef.total, interval, next: f + interval };
      } else if (ef.amount) { setDp(S, S.dp + ef.amount); u.dpProduced += ef.amount; }
    } else if (prim === 'DEBUFF_SHRED') {
      const k = acquireTargets(S, u, num(ef.maxTargets, 3), ef.radius);
      const hit = u.targets.slice(0, k);
      for (const e of hit) P.applyDebuffShred(e, ef, f);
    } else if (prim === 'DISPLACE_FORCE') {
      const k = acquireTargets(S, u, num(ef.maxTargets, 3), ef.radius);
      const hit = u.targets.slice(0, k);
      for (const e of hit) {
        const r = P.applyForceDisplace({ enemy: e, originTile: u.tile, direction: ef.direction, forceLevel: ef.forceLevel, f });
        if (r.immune) immuneConflict(S, u, e, 'DISPLACE_FORCE', 'teleport');
        else if (r.moved) {
          S.geomEpoch++;
          timeline(S, { action: 'force_displace', unitId: u.id, enemyId: e.id, detail: `${ef.direction || 'push'} ${r.tiles}格 (力${r.force}/重${r.mass})` });
        }
      }
    } else if (prim === 'HEAL_SHIELD') {
      const allies = S.deployed.filter((ally) => dist2(ally.tile, u.tile) <= num(ef.radius, u.rangeTiles) + 0.5 + EPS).slice(0, Math.max(1, num(ef.maxTargets, 1)));
      const atk = unitAtk(S, u);
      for (const ally of allies) P.applyHealShield(ally, ef, atk, f);
    } else if (prim === 'UNDYING_SANCTUARY') {
      const targets = ef.targetScope === 'allies'
        ? S.deployed.filter((ally) => dist2(ally.tile, u.tile) <= num(ef.radius, u.rangeTiles) + 0.5 + EPS)
        : [u];
      for (const ally of targets) P.applyUndyingSanctuary(ally, ef, f);
    } else if (prim === 'SP_BATTERY') {
      const targets = ef.targetScope === 'self'
        ? [u]
        : S.deployed.filter((ally) => ally !== u && dist2(ally.tile, u.tile) <= num(ef.radius, u.rangeTiles) + 0.5 + EPS);
      P.applySpBattery(targets, ef, f);
    } else if (prim === 'STEALTH_REVEAL') {
      const durF = Math.round(Math.max(1, num(ef.durationSec, u.rt.durFrames > 0 ? u.rt.durFrames / FPS : 10)) * FPS);
      P.revealStealthEnemies(S.active, u.tile, num(ef.radius, u.rangeTiles), durF, f);
    } else if (prim === 'BUFF_AURA' || prim === 'AMMO_COUNT' || prim === 'REDEPLOY_MOD' || prim === 'SUMMON_TOKEN' || prim === 'CUSTOM_NOTE') {
      // Declarative / structural primitives safely handled without throwing
    }
  }
}

function endSkillFor(S, u, reason) {
  const rt = u.rt;
  const wasDuration = rt.kind === SKILL_KIND.DURATION;
  if (!P.endSkill(rt, S.f, reason)) return;
  u.ext.blockPos = u.tile;
  for (const id of u.controlledAllies) { const ally = S.unitById.get(id); if (ally) P.clearFriendlyControlFrom(ally, u.id); }
  u.controlledAllies.length = 0;
  if (u.sow !== null) {
    u.sow = null;
    S.sowCount--;
    for (const ally of S.deployed) if (ally.sowBonusActive) ally.sowBonusActive = false;
    for (const e of S.enemies) if (e.mark !== null && e.mark.unitId === u.id) e.mark = null;
  }
  if (u.liberator !== null && wasDuration) u.libStart = S.f;
  u.cancelAt = -1;
  const a = u.activeActionId ? S.actionById.get(u.activeActionId) : null;
  if (a) a.skillSpanEnd = S.f;
  u.activeActionId = null;
  timeline(S, { action: 'skill_end', unitId: u.id, detail: reason });
}

function doActivate(S, u, a, how) {
  const rt = u.rt;
  const f = S.f;
  if (!P.activateSkill(rt, f)) return false;
  u.ext.s3AllyTriggerCount = 0;
  if (u.ext.modMeleeBlock && u.ext.skillBlockTile) u.ext.blockPos = u.ext.skillBlockTile;
  if (a) {
    a.activationStart = f;
    a.skillSpanEnd = rt.kind === SKILL_KIND.DURATION ? rt.endFrame : (rt.kind === SKILL_KIND.INSTANT ? f : Infinity);
    u.activeActionId = rt.active ? a.id : null;
    if (a.params.cancelAfterFrames != null && rt.active) { u.cancelAt = f + Math.max(0, Math.round(a.params.cancelAfterFrames)); a.skillSpanEnd = Math.min(a.skillSpanEnd, u.cancelAt); }
  }
  timeline(S, { action: how || 'skill', unitId: u.id, actionId: a ? a.id : null, intent: a ? a.intent.kind : 'AUTO', detail: `${u.skill.name || u.stats.skillName || 'skill'} (${rt.kind}) charges left ${rt.charges}` });
  applyActivationEffects(S, u, a);
  // Mantra S3 passive: when any ally (incl. self) in range activates a skill, apply palsy + elemental burst (up to 3 times per S3)
  if (S.palsyUnits.length > 0 && S.active.length > 0) {
    for (let i = 0; i < S.palsyUnits.length; i++) {
      const m = S.palsyUnits[i];
      if (!m.deployed || !m.rt.active || !(m.ext.skillOnAllySkillPalsy > 0) || m.ext.s3AllyTriggerCount >= 3) continue;
      if (dist2(u.tile, m.tile) > unitRange(m) + 0.5 + EPS) continue;
      m.ext.s3AllyTriggerCount++;
      for (let j = 0; j < S.active.length; j++) {
        const e = S.active[j];
        if (!e.alive || e.leaked || e.hidden || !inRange(m, e)) continue;
        applyEnemyControl(S, m, e, 'palsy', Math.round(1.5 * FPS), null);
      }
    }
  }
  return true;
}

function doDeploy(S, u, a) {
  const f = S.f;
  const rawCost = computeRedeployCost(u.baseDeployCost, u.deployCount);
  const cost = Math.max(0, rawCost + S.nextDeployDiscount);
  if (u.deployed) return { ok: false, reason: 'ALREADY_DEPLOYED' };
  if (f < u.respawnReadyFrame) return { ok: false, reason: 'REDEPLOY_NOT_READY', shortByFrames: u.respawnReadyFrame - f };
  if (S.forbidden.has(u.tile[0] + ',' + u.tile[1])) return { ok: false, reason: 'FORBIDDEN_TILE' };
  let tileInfo = null;
  if (S.tileMap !== null) {
    tileInfo = S.tileMap.get(u.tile[0] + ',' + u.tile[1]) || null;
    if (!tileInfo) return { ok: false, reason: 'OUT_OF_BOUNDS' };
    const bt = String(tileInfo.buildableType || 'NONE').toUpperCase();
    if (bt === 'NONE') return { ok: false, reason: 'INVALID_TILE_UNBUILDABLE' };
    if ((u.isMelee && bt === 'RANGED') || (!u.isMelee && bt === 'MELEE')) {
      return { ok: false, reason: 'INVALID_TILE_TERRAIN' };
    }
  }
  if (S.deployLimit > 0 && !u.isToken) {
    let nonTok = 0;
    for (let i = 0; i < S.deployed.length; i++) if (!S.deployed[i].isToken) nonTok++;
    if (nonTok >= S.deployLimit) return { ok: false, reason: 'DEPLOY_LIMIT_REACHED' };
  }
  if (S.dp - cost < S.dpFloor) return { ok: false, reason: 'DP_SHORTFALL', shortByDp: (cost + S.dpFloor) - S.dp };
  let nextDp = S.dp - cost;
  if (S.deployExtraCost > 0 && nextDp > 0) nextDp = Math.max(0, nextDp - S.deployExtraCost);
  setDp(S, nextDp);
  S.nextDeployDiscount = 0;
  if (u.ext.nextDeployCostDelta) S.nextDeployDiscount = u.ext.nextDeployCostDelta;
  u.paidCost = cost; u.dpSpent += cost;
  u.deployCount++;
  u.deployed = true; u.deployFrame = f;
  u.ext.blockPos = u.tile;
  u.hitsSinceDeploy = 0; u.hitCounter = 0;
  u.attackReadyFrame = f + u.deployDelayFrames;
  u.pendingHitFrame = -1;
  u.scanSkipUntil = 0;
  u.libStart = f;
  u.friendlyControl = null;
  u.ext.spRateScale = (tileInfo && tileInfo.tileKey === 'tile_character' && S.inkTileSpMul > 0 && S.inkTileSpMul !== 1) ? S.inkTileSpMul : 1;
  P.resetSkillOnDeploy(u.rt, f);
  if (u.ext.chargesSpOnHeal) u.ext.healSpReadyFrame = f + Math.max(1, calcAttackIntervalFrames(unitBat(u), unitAspd(u)));
  S.minDpMargin = S.minDpMargin == null ? S.dp : Math.min(S.minDpMargin, S.dp);
  S.deployOrder.push({ frame: f, unitId: u.id, charId: u.charId, cost, deployIndex: u.deployCount, dpAfter: S.dp });
  timeline(S, { action: 'deploy', unitId: u.id, actionId: a ? a.id : null, intent: a ? a.intent.kind : null, cost, dpAfter: S.dp, detail: `deploy #${u.deployCount} cost ${cost}` });
  refreshDeployed(S);
  S.aurasDirty = true;
  if (u.rt.spKind === SP_KIND.DEPLOY) doActivate(S, u, null, 'auto_skill');
  return { ok: true, cost };
}

function doRetreat(S, u, a) {
  if (!u.deployed) return { ok: false, reason: 'NOT_DEPLOYED' };
  if (u.rt.active) endSkillFor(S, u, 'retreat');
  const refund = P.computeRetreatRefund(u);
  setDp(S, S.dp + refund);
  for (const e of S.active) if (e.blocker === u) releaseBlock(S, e);
  for (const id of u.controlledAllies) { const ally = S.unitById.get(id); if (ally) P.clearFriendlyControlFrom(ally, u.id); }
  u.controlledAllies.length = 0;
  u.deployed = false;
  u.blockedVolume = 0;
  u.pendingHitFrame = -1;
  u.dpGen = null;
  u.respawnReadyFrame = S.f + u.respawnFrames;
  timeline(S, { action: 'retreat', unitId: u.id, actionId: a ? a.id : null, intent: a ? a.intent.kind : null, refund, dpAfter: S.dp, detail: `retreat refund ${refund}, redeploy at ${u.respawnReadyFrame}` });
  refreshDeployed(S);
  S.aurasDirty = true;
  return { ok: true, refund };
}

// ===========================================================================
// Lookahead intent compiler
// ===========================================================================
function etaToTile(S, e, tile) {
  const f = S.f;
  const step0 = e.step;
  if (!e.spawned) return (e.spawnFrame - f) + staticEtaToTile(e.rc, tile, step0);
  if (!e.alive || e.leaked) return Infinity;
  const st = e.statuses;
  let t = Math.max(0, st.sleep - f, st.root - f, st.stun - f, st.frozen - f, st.attract - f, st.levitate - f);
  if (e.pendingPhase != null) t = Math.max(t, e.invulnUntil - f);
  if (e.waitUntil > f) t = Math.max(t, e.waitUntil - 1 - f);
  const step = st.sluggish > f ? step0 * SLUGGISH_MOVE_FACTOR : step0;
  let pos = e.pos;
  if (dist2(pos, tile) <= 0.5 + EPS) return t;
  for (let i = e.cpIndex; i < e.rc.cps.length; i++) {
    const cp = e.rc.cps[i];
    if (cp.type === 'MOVE' && cp.pos) {
      const ps = pointSegment(tile, pos, cp.pos);
      if (ps.d <= 0.5 + EPS) return t + framesToCover(ps.along, step);
      t += framesToCover(dist2(pos, cp.pos), step);
      pos = cp.pos;
    } else if (cp.type === 'WAIT_FOR_SECONDS') t += cp.frames;
    else if (cp.type === 'WAIT_CURRENT_FRAGMENT_TIME' || cp.type === 'WAIT_CURRENT_WAVE_TIME') t = Math.max(t, e.fragmentStart + cp.frames - f);
    else if (cp.type === 'APPEAR_AT_POS' && cp.pos) pos = cp.pos;
  }
  return Infinity;
}

function tryAction(S, a, u) {
  if (a.action === 'deploy') return doDeploy(S, u, a);
  if (a.action === 'retreat') return doRetreat(S, u, a);
  if (a.action === 'cancel_skill') {
    if (!u.rt.active) return { ok: false, reason: 'SKILL_NOT_ACTIVE' };
    if (!u.rt.manualCancel) return { ok: false, reason: 'CANCEL_NOT_ALLOWED' };
    endSkillFor(S, u, 'manual_cancel');
    return { ok: true };
  }
  if (a.action === 'skill') {
    if (!u.deployed) return { ok: false, reason: 'UNIT_NOT_DEPLOYED' };
    const k = a.intent.kind === 'READY_ON_CHARGE_K' ? Math.max(1, num(a.intent.k, 1)) : 1;
    if (!P.isSkillReady(u.rt, k)) {
      const fr = P.framesUntilReady(u.rt, S.f, k);
      return { ok: false, reason: 'SKILL_NOT_READY', shortByFrames: Number.isFinite(fr) ? fr : null };
    }
    const fires = a.intent.kind === 'READY_ON_CHARGE_K' && u.rt.kind === SKILL_KIND.INSTANT ? num(a.intent.fireCount, k) : 1;
    for (let i = 0; i < fires; i++) doActivate(S, u, a, 'skill');
    return { ok: true };
  }
  return { ok: false, reason: 'UNKNOWN_ACTION' };
}

function resolveAction(S, a, status) {
  a.status = status; a.firedFrame = S.f;
  S.pendingDirty = true;
  if (!a.optional) S.pendingRequired--;
  if (a.action === 'skill') { const u = S.unitById.get(a.unitId); if (u) u.pendingSkillCount--; }
}
function finishAction(S, a) {
  resolveAction(S, a, 'done');
  if (a.action === 'deploy' || a.action === 'retreat' || a.action === 'cancel_skill') a.skillSpanEnd = S.f;
}
function failAction(S, a, res, type) {
  resolveAction(S, a, 'failed');
  violate(S, { type: type || res.reason, unitId: a.unitId, actionId: a.id, intent: a.intent.kind, shortByFrames: res.shortByFrames, shortByDp: res.shortByDp, detail: `${a.action} ${a.unitId} @${S.f} failed: ${res.reason}` });
}
function lateNote(S, a, res, type) {
  if (a.noted) return;
  a.noted = true;
  violate(S, { type, unitId: a.unitId, actionId: a.id, intent: a.intent.kind, shortByFrames: res.shortByFrames, shortByDp: res.shortByDp, detail: `${a.action} ${a.unitId} wanted @${S.f} but ${res.reason}${res.shortByFrames != null ? ` (short ${res.shortByFrames}f)` : ''}${res.shortByDp != null ? ` (short ${res.shortByDp} DP)` : ''}` });
}
function attemptLate(S, a, u, type) {
  const res = tryAction(S, a, u);
  if (res.ok) finishAction(S, a);
  else if (a.intent.strict) failAction(S, a, res, type);
  else lateNote(S, a, res, type);
}

function processIntents(S) {
  const f = S.f;
  const list = S.pendingList;
  if (S.pendingDirty) {
    let w = 0;
    for (let i = 0; i < list.length; i++) if (list[i].status === 'pending') list[w++] = list[i];
    list.length = w;
    S.pendingDirty = false;
  }
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.status !== 'pending') continue;
    const it = a.intent;
    if (it.notBefore !== null && f < it.notBefore) continue;
    if (it.kind === 'FIXED_FRAME' && f < a.frame) continue;
    const u = a.unit;
    if (u === null) { failAction(S, a, { reason: 'UNKNOWN_UNIT' }, 'INVALID_ACTION'); continue; }
    if (a.afterAction !== null && a.afterAction.status !== 'done') continue;
    switch (it.kind) {
      case 'FIXED_FRAME': {
        const res = tryAction(S, a, u);
        if (res.ok) finishAction(S, a);
        else if (it.strict === false) lateNote(S, a, res, 'FIXED_FRAME_SLIPPED');
        else failAction(S, a, res, res.reason);
        break;
      }
      case 'ASAP_ON_DP': {
        if (a.action !== 'deploy') { const res = tryAction(S, a, u); if (res.ok) finishAction(S, a); break; }
        const rawCost = computeRedeployCost(u.baseDeployCost, u.deployCount);
        const cost = Math.max(0, rawCost + S.nextDeployDiscount);
        if (!u.deployed && f >= u.respawnReadyFrame && (S.dp - cost) >= S.dpFloor) {
          if (S.deployLimit > 0 && !u.isToken) {
            let nonTok = 0;
            for (let j = 0; j < S.deployed.length; j++) if (!S.deployed[j].isToken) nonTok++;
            if (nonTok >= S.deployLimit) break;
          }
          const res = doDeploy(S, u, a);
          if (res.ok) finishAction(S, a); else failAction(S, a, res);
        }
        break;
      }
      case 'READY_ON_SP':
      case 'READY_ON_CHARGE_K': {
        if (!u.deployed) break;
        const k = it.kind === 'READY_ON_CHARGE_K' ? a.k : 1;
        if (P.isSkillReady(u.rt, k)) { const res = tryAction(S, a, u); if (res.ok) finishAction(S, a); }
        break;
      }
      case 'INTERCEPT_AT_TILE': {
        const e = a.enemy;
        if (e === null) { failAction(S, a, { reason: 'UNKNOWN_ENEMY' }, 'INVALID_ACTION'); break; }
        if (!a.noted) {
          if (f < a.etaSkipUntil && a.etaEpoch === S.geomEpoch) break;
          const eta = etaToTile(S, e, a.tile);
          if (eta > a.lead) {
            const edgePad = e.step > 0 ? Math.ceil(0.5 / e.step) + 2 : 2;
            if (e.statuses.sluggish <= f && Number.isFinite(eta) && (eta - a.lead) > edgePad) { a.etaSkipUntil = f + Math.floor(eta - a.lead - edgePad); a.etaEpoch = S.geomEpoch; }
            break;
          }
        }
        attemptLate(S, a, u, 'INTERCEPT_LATE');
        break;
      }
      case 'CHAIN_AFTER_SPAN': {
        const ref = a.refAction;
        if (ref === null || ref.status !== 'done') break;
        const spanEnd = it.span === 'control' ? (Number.isFinite(ref.controlSpanEnd) ? ref.controlSpanEnd : ref.skillSpanEnd) : ref.skillSpanEnd;
        if (!Number.isFinite(spanEnd)) break;
        if (f >= spanEnd + a.offsetFrames) attemptLate(S, a, u, 'CHAIN_LATE');
        break;
      }
      case 'RETREAT_AFTER_SKILL': {
        if (!u.deployed) break;
        const ref = a.refAction;
        let endF = null;
        if (ref !== null) { if (ref.status === 'done' && !u.rt.active && Number.isFinite(ref.skillSpanEnd)) endF = ref.skillSpanEnd; }
        else if (u.rt.lastEndFrame >= u.deployFrame && u.rt.activations > 0 && !u.rt.active) endF = u.rt.lastEndFrame;
        if (endF != null && f >= endF + a.offsetFrames) { const res = doRetreat(S, u, a); if (res.ok) finishAction(S, a); else failAction(S, a, res); }
        break;
      }
      case 'RETREAT_AFTER_N_HITS': {
        if (!u.deployed) break;
        if (u.hitsSinceDeploy >= a.hitN) { const res = doRetreat(S, u, a); if (res.ok) finishAction(S, a); else failAction(S, a, res); }
        break;
      }
      default:
        failAction(S, a, { reason: 'UNKNOWN_INTENT' }, 'INVALID_ACTION');
    }
  }
}

// ===========================================================================
// Enemies
// ===========================================================================
function leak(S, e) {
  e.leaked = true; e.leakFrame = S.f;
  S.activeDirty = true;
  releaseBlock(S, e);
  timeline(S, { action: 'enemy_leaked', enemyId: e.id });
  if (!S.allowLeaks) violate(S, { type: 'ENEMY_LEAKED', enemyId: e.id, detail: `${e.name} reached the exit` });
}

function arrive(S, e, consumedFrame) {
  const f = S.f;
  const off = consumedFrame ? 1 : 0;
  const cps = e.rc.cps;
  while (e.cpIndex < cps.length && cps[e.cpIndex].type !== 'MOVE') {
    const cp = cps[e.cpIndex];
    e.cpIndex++;
    if (cp.type === 'WAIT_FOR_SECONDS') {
      if (cp.frames > 0) { e.waitUntil = f + cp.frames + off; return; }
    } else if (cp.type === 'WAIT_FOR_PLAY_TIME') {
      if (cp.frames > f) { e.waitUntil = cp.frames + off; return; }
    } else if (cp.type === 'WAIT_CURRENT_FRAGMENT_TIME' || cp.type === 'WAIT_CURRENT_WAVE_TIME') {
      const tgt = e.fragmentStart + cp.frames;
      if (tgt > f) { e.absorbedFrames += tgt - f; e.waitUntil = tgt + off; return; }
      if (tgt < f) {
        e.barrierOvershootFrames += f - tgt;
        violate(S, { severity: 'warning', type: 'WAIT_BARRIER_OVERSHOOT', enemyId: e.id, detail: `${e.id} reached fragment barrier ${f - tgt}f late (not absorbed)` });
      }
    } else if (cp.type === 'DISAPPEAR') {
      e.hidden = true; releaseBlock(S, e);
    } else if (cp.type === 'APPEAR_AT_POS') {
      if (cp.pos) { e.pos[0] = cp.pos[0]; e.pos[1] = cp.pos[1]; }
      e.hidden = false;
      S.geomEpoch++;
    }
  }
  if (e.cpIndex >= cps.length) leak(S, e);
}

function spawnEnemy(S, e) {
  e.spawned = true;
  e.pos[0] = e.rc.start[0]; e.pos[1] = e.rc.start[1];
  e.attackReadyFrame = S.f;
  timeline(S, { action: 'enemy_spawn', enemyId: e.id });
  arrive(S, e, true);
}

function stepEnemy(S, e) {
  const f = S.f;
  if (!e.alive || e.leaked || e.pendingPhase !== null || e.blocker !== null) return;
  const st = e.statuses;
  if (st.sleep > f || st.stun > f || st.frozen > f || st.root > f || st.attract > f || st.levitate > f) return;
  if (f < e.waitUntil) return;
  const cps = e.rc.cps;
  if (e.cpIndex < cps.length && cps[e.cpIndex].type !== 'MOVE') { arrive(S, e, false); if (f < e.waitUntil || e.leaked) return; }
  const cp = cps[e.cpIndex];
  if (!cp) { leak(S, e); return; }
  let step = e.step;
  if (st.sluggish > f) step *= SLUGGISH_MOVE_FACTOR;
  const dx = cp.pos[0] - e.pos[0], dy = cp.pos[1] - e.pos[1];
  const d = Math.sqrt(dx * dx + dy * dy);
  if (d <= step + EPS) {
    e.pos[0] = cp.pos[0]; e.pos[1] = cp.pos[1];
    e.progress += d;
    e.cpIndex++;
    arrive(S, e, true);
  } else {
    e.pos[0] += dx / d * step; e.pos[1] += dy / d * step;
    e.progress += step;
  }
}

function updateBlocking(S) {
  const melee = S.meleeDeployed;
  if (melee.length === 0 && S.blockedCount === 0) return;
  const active = S.active;
  for (let i = 0; i < active.length; i++) {
    const e = active[i];
    if (!e.alive || e.leaked) continue;
    const b = e.blocker;
    if (b !== null) {
      const bp = b.ext.blockPos;
      const ok = b.deployed && unitBlock(S, b) > 0 && !e.hidden && Math.abs(e.pos[0] - bp[0]) <= 0.5 + EPS && Math.abs(e.pos[1] - bp[1]) <= 0.5 + EPS;
      if (ok) continue;
      releaseBlock(S, e);
    }
    if (e.hidden || e.motion === 'FLY' || e.pendingPhase !== null) continue;
    for (let j = 0; j < melee.length; j++) {
      const u = melee[j];
      const bp = u.ext.blockPos;
      if (Math.abs(e.pos[0] - bp[0]) > 0.5 + EPS || Math.abs(e.pos[1] - bp[1]) > 0.5 + EPS) continue;
      const cap = unitBlock(S, u);
      if (cap > 0 && u.blockedVolume + e.volume <= cap) { e.blocker = u; e.blockedBy = u.id; u.blockedVolume += e.volume; S.blockedCount++; break; }
    }
  }
}

function updateSow(S, u) {
  const sow = u.sow;
  const f = S.f;
  let occupied = false;
  const active = S.active;
  for (let i = 0; i < active.length; i++) {
    const e = active[i];
    if (!e.alive || e.leaked || e.hidden || e.motion === 'FLY') continue;
    for (let t = 0; t < sow.tiles.length; t++) {
      const tile = sow.tiles[t];
      if (Math.abs(e.pos[0] - tile[0]) <= 0.5 + EPS && Math.abs(e.pos[1] - tile[1]) <= 0.5 + EPS) {
        occupied = true;
        if (e.mark === null) {
          if (P.isImmune(e, 'teleport')) immuneConflict(S, u, e, 'DISPLACE_TELEPORT', 'teleport');
          else e.mark = { unitId: u.id, tile: tile.slice(), maxDistance: sow.maxDistance, cpIndex: e.cpIndex };
        }
      }
    }
    if (e.mark !== null && e.mark.unitId === u.id && P.sowReturnCheck(e, e.mark, f)) {
      S.geomEpoch++;
      releaseBlock(S, e);
      if (e.teleports <= 3 || e.teleports % 10 === 0) timeline(S, { action: 'teleport_return', unitId: u.id, enemyId: e.id, detail: `returned to sow tile (${e.mark.tile}) #${e.teleports}` });
    }
  }
  if (occupied !== u.sowBonusActive) {
    for (const ally of S.deployed) {
      if (ally === u || dist2(ally.tile, u.tile) <= u.rangeTiles + 0.5 + EPS) {
        ally.sowBonusActive = occupied; ally.sowBonusAtk = sow.atk; ally.sowBonusAspd = sow.aspd;
      }
    }
    u.sowBonusActive = occupied;
  }
}

// ===========================================================================
// Attacks
// ===========================================================================
function resolveHit(S, u) {
  const f = S.f;
  const rt = u.rt;
  const active = rt.active;
  const strike = active && rt.kind === SKILL_KIND.POWER_STRIKE;
  const baseAtk = unitAtk(S, u);
  const scale = (strike || active) && u.modAtkScale >= 0 ? u.modAtkScale : 1;
  const atk = baseAtk * scale;
  const dtype = active && u.modDamageType ? u.modDamageType : u.damageType;
  const flatResShred = (active && u.ext.modResShredFlat > 0) ? u.ext.modResShredFlat : u.ext.passiveResShredFlat;
  const hitOpts = flatResShred > 0 ? { flatShred: flatResShred } : null;
  const curAction = u.activeActionId ? S.actionById.get(u.activeActionId) : null;
  let landed = 0;
  for (let i = 0; i < u.pendingCount; i++) {
    const e = u.targets[i];
    if (!e || !e.alive || e.leaked || e.hidden) continue;
    landed++;
    dealDamage(S, u, e, P.computeHitDamage(atk, dtype, e, f, hitOpts), strike ? 'power_strike' : 'attack');
    if (u.elementOnHit && e.alive) applyElement(S, u, e, u.elementOnHit.element, baseAtk * num(u.elementOnHit.atkRatio, 0) * (strike ? u.modElementScale : 1));
    u.hitCounter++;
    if (!u.hasHitEffects) continue;
    for (const ef of u.effects) {
      const on = ef.on || 'activate';
      if (on === 'activate') continue;
      if (on === 'strike' && !strike) continue;
      if ((on === 'hit' || on === 'everyNthHit') && !active && !ef.always) continue;
      if (on === 'everyNthHit' && (u.hitCounter % Math.max(1, num(ef.n, 1))) !== 0) continue;
      if (!e.alive) continue;
      if (ef.primitive === 'CONTROL_SPAN' && (ef.side || 'enemy') === 'enemy') applyEnemyControl(S, u, e, ef.status, Math.round(num(ef.durationSec, 0) * FPS), curAction);
      else if (ef.primitive === 'ELEMENT_BUILDUP') applyElement(S, u, e, ef.element, baseAtk * num(ef.atkRatio, 0) + num(ef.flat, 0));
      else if (ef.primitive === 'DP_GAIN' && ef.perHit) { setDp(S, S.dp + ef.perHit); u.dpProduced += ef.perHit; }
      else if (ef.primitive === 'DEBUFF_SHRED') P.applyDebuffShred(e, ef, f);
      else if (ef.primitive === 'DISPLACE_FORCE') {
        const r = P.applyForceDisplace({ enemy: e, originTile: u.tile, direction: ef.direction, forceLevel: ef.forceLevel, f });
        if (r.immune) immuneConflict(S, u, e, 'DISPLACE_FORCE', 'teleport');
        else if (r.moved) S.geomEpoch++;
      } else if (ef.primitive === 'SP_BATTERY' && ef.spAmount) {
        P.applySpBattery([u], ef, f);
      } else if (ef.primitive === 'STEALTH_REVEAL') {
        e.stealthRevealedUntil = Math.max(e.stealthRevealedUntil || -1, f + Math.round(Math.max(1, num(ef.durationSec, 3)) * FPS));
      }
    }
  }
  u.pendingHitFrame = -1;
  u.pendingCount = 0;
  if (landed > 0) {
    u.hits++; u.hitsSinceDeploy++;
    if (rt.spKind === SP_KIND.ATTACK) P.gainSp(rt, FPS, f);
    if (rt.active && rt.ammoMax > 0 && P.consumeAmmo(rt, f, 1) && !rt.active) timeline(S, { action: 'skill_end', unitId: u.id, detail: 'ammo' });
    if (strike && P.consumePowerStrike(rt, f) && !rt.active) timeline(S, { action: 'skill_end', unitId: u.id, detail: 'strike' });
  }
}

function stepAttack(S, u) {
  const f = S.f;
  if (u.pendingHitFrame < 0) {
    if (f < u.attackReadyFrame) return;
    if (f < u.scanSkipUntil && u.scanEpoch === S.geomEpoch) return;
  }
  if (isFc(u, f)) { u.pendingHitFrame = -1; return; }
  if (u.pendingHitFrame >= 0 && f >= u.pendingHitFrame) resolveHit(S, u);
  if (u.pendingHitFrame >= 0 || f < u.attackReadyFrame || !unitCanAttack(S, u)) return;
  if (f < u.scanSkipUntil && u.scanEpoch === S.geomEpoch) return;
  const count = acquireTargets(S, u, u.rt.active ? u.maxTargetsSkill : 1);
  if (count === 0) {
    const gap = u.minGap;
    if (gap > 0 && S.maxEnemyStep > 0) { u.scanSkipUntil = f + (Number.isFinite(gap) ? Math.floor(gap / S.maxEnemyStep) : 1e9); u.scanEpoch = S.geomEpoch; }
    return;
  }
  const aspd = unitAspd(u);
  const windup = scaleWindupFrames(u.windupFrames, u.baselineAspd, aspd);
  u.pendingCount = count;
  u.pendingHitFrame = f + windup;
  u.attackReadyFrame = f + Math.max(1, calcAttackIntervalFrames(unitBat(u), aspd));
  if (windup === 0) resolveHit(S, u);
}

function stepEnemyAttacks(S) {
  const f = S.f;
  const active = S.active;
  for (let i = 0; i < active.length; i++) {
    const e = active[i];
    const b = e.blocker;
    if (b === null || !e.alive || f < e.attackReadyFrame || e.pendingPhase !== null) continue;
    const st = e.statuses;
    if (st.sleep > f || st.stun > f || st.frozen > f || st.tremble > f || st.palsy > f || st.levitate > f || st.attract > f) continue;
    if (b.rt.spKind === SP_KIND.DAMAGE) P.gainSp(b.rt, FPS, f);
    e.attackReadyFrame = f + Math.max(1, calcAttackIntervalFrames(num(e.attrs.baseAttackTime, 2), num(e.attrs.attackSpeed, 100)));
  }
}

function refreshAuras(S) {
  const map = P.evaluateAuras(S.deployed, S.units);
  for (const u of S.units) {
    const r = map.get(u.id);
    u.auraAspd = r ? r.aspd : 0; u.auraAtkPct = r ? r.atkPct : 0; u.auraHpPct = r ? r.hpPct : 0;
    u.spEveryFrames = r ? r.spEveryFrames : 0; u.spAmount = r ? r.spAmount : 0;
  }
  S.aurasDirty = false;
}

function runFrameLoop(S, tracker, hasWindows, killDeadline, hasKillDeadlines, maxFrames, horizon, runFullHorizon) {
  const deployed = S.deployed;
  const sleepDotUnits = S.sleepDotUnits;
  const active = S.active;
  const spawnQueue = S.spawnQueue;
  let lastFrame = 0;

  for (let f = 0; f < maxFrames; f++) {
    S.f = f;
    lastFrame = f;
    // 1) natural DP recovery (f >= 1; f = 0 is the opening balance, spends at f = 0 DO deduct)
    if (f >= 1) {
      if (S.dp < S.maxCost && S.dpMilli > 0) {
        S.acc += S.dpMilli;
        if (S.acc >= 30000) {
          const gained = (S.acc / 30000) | 0;
          S.acc -= gained * 30000;
          setDp(S, S.dp + gained);
          if (S.dp >= S.maxCost) S.acc = 0;
        }
      } else if (S.dp >= S.maxCost) S.acc = 0;
    }
    // 2) boss phase transitions + elemental DoT
    if (S.activeDirty) compactActive(S);
    for (let i = 0; i < active.length; i++) {
      const e = active[i];
      if (!e.alive) continue;
      if (e.pendingPhase !== null && P.tickBossPhase(e, f)) timeline(S, { action: 'boss_phase_enter', enemyId: e.id, detail: `phase ${e.phaseIndex} hp ${e.hp}` });
      if (e.impair !== null) { const dot = P.tickElement(e, f); if (dot > 0) dealDamage(S, null, e, dot, 'element_dot'); }
    }
    // 2.5) Optional stage periodic print wave (e.g. CC#5 涤墨作战 38s 拓印)
    if (S.envPrint !== null && f >= S.envPrint.nextFrame) {
      S.envPrint.count++;
      S.envPrint.nextFrame += S.envPrint.periodFrames;
      const baseDmg = S.envPrint.enemyDmg;
      const reduced = S.envPrint.reducedEnemies;
      for (let i = 0; i < active.length; i++) {
        const e = active[i];
        if (!e.alive || e.leaked || e.hidden) continue;
        const mul = (reduced && reduced[e.enemyId] != null) ? reduced[e.enemyId] : 1;
        if (baseDmg * mul > 0) dealDamage(S, null, e, baseDmg * mul, 'env_print');
      }
      timeline(S, { action: 'env_print', detail: `拓印 #${S.envPrint.count} (敌${baseDmg}真伤)` });
    }
    // 3) skill timers / scheduled manual cancels / DP generation
    for (let i = 0; i < deployed.length; i++) {
      const u = deployed[i];
      const rt = u.rt;
      if (rt.active) {
        if (u.cancelAt >= 0 && f >= u.cancelAt) endSkillFor(S, u, 'manual_cancel');
        else if (rt.kind === SKILL_KIND.DURATION && f >= rt.endFrame) endSkillFor(S, u, 'duration');
      }
      if (u.dpGen !== null && f >= u.dpGen.next) {
        setDp(S, S.dp + 1); u.dpProduced += 1;
        u.dpGen.remaining--; u.dpGen.next += u.dpGen.interval;
        if (u.dpGen.remaining <= 0) u.dpGen = null;
      }
    }
    // 4) intents (lookahead compiler)
    if (S.pendingList.length) processIntents(S);
    if (S.aurasDirty) refreshAuras(S);
    // 5) AUTO skills
    for (let i = 0; i < deployed.length; i++) {
      const u = deployed[i];
      if (u.rt.auto && u.pendingSkillCount <= 0 && !u.rt.active && u.rt.charges > 0 && !isFc(u, f)) doActivate(S, u, null, 'auto_skill');
    }
    // 6) enemies: motion, then spawns (the spawn frame stands still)
    for (let i = 0; i < active.length; i++) stepEnemy(S, active[i]);
    while (S.spawnPtr < spawnQueue.length && spawnQueue[S.spawnPtr].spawnFrame <= f) {
      const e = spawnQueue[S.spawnPtr++];
      active.push(e);
      S.geomEpoch++;
      spawnEnemy(S, e);
    }
    if (S.activeDirty) compactActive(S);
    if (active.length > 0) {
      // 7) blocking
      updateBlocking(S);
      // 8) sow-return teleports
      if (S.sowCount > 0) for (let i = 0; i < deployed.length; i++) if (deployed[i].sow !== null) updateSow(S, deployed[i]);
      // 9) friendly attacks (+ Titi-style sleep DoT)
      for (let i = 0; i < deployed.length; i++) {
        const u = deployed[i];
        if (u.attacks || u.pendingHitFrame >= 0) stepAttack(S, u);
      }
      if (sleepDotUnits.length > 0) {
        for (let i = 0; i < sleepDotUnits.length; i++) {
          const u = sleepDotUnits[i];
          if (f > u.deployFrame && (f - u.deployFrame) % FPS === 0) {
            for (let j = 0; j < active.length; j++) { const e = active[j]; if (e.alive && e.statuses.sleep > f) dealDamage(S, u, e, P.computeHitDamage(unitAtk(S, u) * u.sleepDotAtkScale, 'ARTS', e, f), 'sleep_dot'); }
          }
        }
      }
      // 10) enemy attacks on blockers (hit-recovery SP)
      if (S.blockedCount > 0) stepEnemyAttacks(S);
    } else {
      for (let i = 0; i < deployed.length; i++) if (deployed[i].pendingHitFrame >= 0) stepAttack(S, deployed[i]);
    }
    // 11) SP: natural recovery + aura SP + incoming-hit SP + medic heal-tick SP
    for (let i = 0; i < deployed.length; i++) {
      const u = deployed[i];
      const rt = u.rt;
      if (rt.spKind === SP_KIND.TIME && rt.charges < rt.maxCharges && rt.spCostU > 0 && f >= rt.lockoutUntil && (!rt.active || rt.kind === SKILL_KIND.INSTANT)) {
        const rate = u.ext.spRateScale;
        if (rate === 1) {
          if (++rt.spU >= rt.spCostU) { rt.spU -= rt.spCostU; if (++rt.charges >= rt.maxCharges) rt.spU = 0; }
        } else {
          rt.spU += rate;
          if (rt.spU >= rt.spCostU - 1e-9) { rt.spU -= rt.spCostU; if (++rt.charges >= rt.maxCharges) rt.spU = 0; }
        }
      }
      if (u.ext.chargesSpOnHeal && rt.spKind === SP_KIND.ATTACK && !rt.active && rt.charges < rt.maxCharges && f >= rt.lockoutUntil && f >= u.ext.healSpReadyFrame) {
        P.gainSp(rt, FPS, f);
        u.ext.healSpReadyFrame = f + Math.max(1, calcAttackIntervalFrames(unitBat(u), unitAspd(u)));
      }
      if (u.spEveryFrames > 0 && f > u.deployFrame && (f - u.deployFrame) % u.spEveryFrames === 0) P.gainSp(rt, u.spAmount * FPS, f);
      if (u.incomingHitIntervalFrames > 0 && rt.spKind === SP_KIND.DAMAGE && f > u.deployFrame && (f - u.deployFrame) % u.incomingHitIntervalFrames === 0) P.gainSp(rt, FPS, f);
    }
    // 12) control gaps
    if (hasWindows) tracker.sample(f);
    // 13) kill deadlines
    if (hasKillDeadlines) {
      for (let i = 0; i < killDeadline.length; i++) {
        const kd = killDeadline[i];
        if (kd.byFrame === f) { const e = kd.enemy; kd.hpAtDeadline = e ? (e.alive ? e.hp : 0) : null; }
      }
    }
    // 14) early exit once everything is resolved
    if (!runFullHorizon && f >= horizon && S.pendingRequired <= 0 && S.spawnPtr >= spawnQueue.length) {
      let alive = false;
      for (let i = 0; i < active.length; i++) { const e = active[i]; if (e.alive && !e.leaked) { alive = true; break; } }
      if (!alive) break;
    }
  }
  return lastFrame;
}

// ===========================================================================
// Main entry
// ===========================================================================
/**
 * Run a playbook forward. Returns the SimResult contract:
 * { passed, elapsedMs, totalFrames, compiledTimeline, deployOrder, dpCurve, controlGaps, immuneConflicts,
 *   violations, metrics: { minDpMargin, vanguardDpSurplus, killMargins, maxControlGapFrames }, failureFrameSnapshot }
 * (+ enemySummary / unitSummary diagnostics)
 */
function buildTileMap(mapData) {
  if (!mapData || !Array.isArray(mapData.map) || !Array.isArray(mapData.tiles)) return null;
  const H = mapData.map.length;
  const out = new Map();
  for (let rIdx = 0; rIdx < H; rIdx++) {
    const rowArr = mapData.map[rIdx];
    if (!Array.isArray(rowArr)) continue;
    const gameRow = H - 1 - rIdx;
    for (let col = 0; col < rowArr.length; col++) {
      const t = mapData.tiles[rowArr[col]];
      if (t) out.set(col + ',' + gameRow, { tileKey: t.tileKey || '', buildableType: t.buildableType || 'NONE' });
    }
  }
  return out;
}

function simulatePlaybook(playbook, options) {
  const t0 = now();
  const opts = options || {};
  const pb = playbook || {};
  const stage = applyRunesToStage(pb.stage || {}, (pb.stage && pb.stage.runes) || pb.runes || []);
  const runes = stage.runes || [];
  const moveMult = stage.moveMultiplier;

  const units = normalizeOperatorEntries(pb, opts).map((e, i) => buildUnit(e, i, runes, opts));
  const enemies = (pb.enemies || []).map((e, i) => buildEnemy(e, i, runes, moveMult));
  const objectives = pb.objectives || {};
  const actions = (pb.actions || []).map((a, i) => {
    const intent = Object.assign({ kind: 'FIXED_FRAME' }, a.intent || (a.frame != null ? { kind: 'FIXED_FRAME', frame: a.frame } : {}));
    return {
      id: a.id || `A${i + 1}`,
      unitId: a.unitId,
      action: String(a.action || a.type || 'deploy').toLowerCase(),
      intent: {
        kind: String(intent.kind), frame: intent.frame, notBefore: intent.notBefore == null ? null : Number(intent.notBefore), after: intent.after || null,
        strict: intent.strict, k: intent.k, fireCount: intent.fireCount, enemyId: intent.enemyId || null, tile: intent.tile, leadFrames: intent.leadFrames,
        afterActionId: intent.afterActionId || null, span: intent.span || null, offsetFrames: intent.offsetFrames, n: intent.n
      },
      frame: Math.round(num(intent.frame, 0)),
      tile: toPos(intent.tile),
      lead: Math.max(0, Math.round(num(intent.leadFrames, 0))),
      offsetFrames: Math.round(num(intent.offsetFrames, 0)),
      k: Math.max(1, num(intent.k, 1)),
      hitN: Math.max(1, num(intent.n, 1)),
      etaSkipUntil: 0, etaEpoch: -1,
      unit: null, enemy: null, afterAction: null, refAction: null,
      params: a.params || {},
      optional: !!a.optional,
      status: 'pending', firedFrame: -1, noted: false,
      skillSpanEnd: NaN, controlSpanEnd: NaN, activationStart: -1
    };
  });

  let maxEnemyStep = 0;
  for (const e of enemies) if (e.step > maxEnemyStep) maxEnemyStep = e.step;

  // ---- horizon ----
  let horizon = 0;
  for (const e of enemies) {
    const tl = compileRouteTimeline(e.rc, e.step * FPS / (moveMult || 1), moveMult);
    horizon = Math.max(horizon, e.spawnFrame + (Number.isFinite(tl.totalFrames) ? tl.totalFrames : 0));
  }
  for (const a of actions) if (a.intent.frame != null) horizon = Math.max(horizon, a.frame);
  for (const k of (objectives.kills || [])) horizon = Math.max(horizon, num(k.byFrame, 0));
  for (const w of (objectives.controlWindows || [])) if (Number.isFinite(w.endFrame)) horizon = Math.max(horizon, w.endFrame);
  const maxFrames = Math.min(C.DEFAULT_MAX_FRAMES, Math.max(1, Math.round(num(opts.maxFrames, num(pb.maxFrames, Math.max(FPS * 30, horizon + 30 * FPS))))));

  const dpFloor = units.reduce((m, u) => Math.min(m, u.ext.dpFloor || 0), 0);
  const tileMap = buildTileMap(stage.mapData);
  const envPrintCfg = stage.envPrint && stage.envPrint.periodSec > 0
    ? {
      nextFrame: Math.max(1, Math.round(num(stage.envPrint.firstSec, stage.envPrint.periodSec) * FPS)),
      periodFrames: Math.max(1, Math.round(num(stage.envPrint.periodSec, 38) * FPS)),
      enemyDmg: Math.max(0, num(stage.envPrint.enemyDmg, 3000)),
      reducedEnemies: stage.envPrint.reducedEnemies || null,
      count: 0,
    }
    : null;

  const S = {
    f: 0,
    dp: stage.initialCost,
    dpFloor,
    deployExtraCost: Math.max(0, num(stage.deployExtraCost, 0)),
    squadLimit: stage.squadLimit != null ? Math.max(0, Math.trunc(Number(stage.squadLimit))) : 0,
    deployLimit: stage.deployLimit != null ? Math.max(0, Math.trunc(Number(stage.deployLimit))) : 0,
    inkTileSpMul: stage.inkTileSpMul != null ? Number(stage.inkTileSpMul) : 1,
    nextDeployDiscount: 0,
    tileMap,
    envPrint: envPrintCfg,
    acc: 0,
    maxCost: stage.maxCost,
    dpMilli: stage.dpMilliPerSec,
    forbidden: new Set((stage.forbiddenTiles || []).map((t) => t[0] + ',' + t[1])),
    units,
    palsyUnits: units.filter((u) => u.ext.palsyElementalScale > 0 || u.ext.skillOnAllySkillPalsy > 0),
    unitById: new Map(units.map((u) => [u.id, u])),
    enemies,
    enemyById: new Map(enemies.map((e) => [e.id, e])),
    spawnQueue: enemies.slice().sort((a, b) => a.spawnFrame - b.spawnFrame),
    spawnPtr: 0,
    active: objArray(),
    activeDirty: false,
    geomEpoch: 0,
    maxEnemyStep,
    actions,
    actionById: new Map(actions.map((a) => [a.id, a])),
    pendingList: objArray(),
    pendingDirty: false,
    pendingRequired: actions.filter((a) => !a.optional).length,
    allowLeaks: !!objectives.allowLeaks,
    dpCurve: objArray(),
    compiledTimeline: objArray(),
    deployOrder: objArray(),
    violations: objArray(),
    immuneConflicts: objArray(),
    immuneSeen: new Set(),
    failureFrameSnapshot: null,
    minDpMargin: null,
    aurasDirty: true,
    deployed: objArray(),
    meleeDeployed: objArray(),
    sleepDotUnits: objArray(),
    blockedCount: 0,
    sowCount: 0
  };
  for (const a of actions) {
    a.unit = S.unitById.get(a.unitId) || null;
    a.enemy = a.intent.enemyId ? (S.enemyById.get(a.intent.enemyId) || null) : null;
    a.afterAction = a.intent.after ? (S.actionById.get(a.intent.after) || null) : null;
    const refId = a.intent.kind === 'CHAIN_AFTER_SPAN' ? (a.intent.afterActionId || a.intent.after) : a.intent.afterActionId;
    a.refAction = refId ? (S.actionById.get(refId) || null) : null;
    S.pendingList.push(a);
    if (a.action === 'skill' && a.unit) a.unit.pendingSkillCount++;
  }
  S.dpCurve.push({ frame: 0, dp: stage.initialCost });
  if (S.squadLimit > 0) {
    const nonTokenSquad = units.filter((u) => !u.isToken).length;
    if (nonTokenSquad > S.squadLimit) {
      violate(S, { type: 'SQUAD_LIMIT_EXCEEDED', detail: `squad size ${nonTokenSquad} exceeds limit ${S.squadLimit}` });
    }
  }
  const tracker = new P.ControlGapTracker(objectives.controlWindows || []);
  tracker.bindEnemies(S.enemyById);
  const hasWindows = tracker.windows.length > 0;
  const killDeadline = [];
  for (const k of (objectives.kills || [])) killDeadline.push({ enemyId: k.enemyId, enemy: S.enemyById.get(k.enemyId) || null, byFrame: Math.round(num(k.byFrame, maxFrames)), hpAtDeadline: null });
  const hasKillDeadlines = killDeadline.length > 0;

  const lastFrame = runFrameLoop(S, tracker, hasWindows, killDeadline, hasKillDeadlines, maxFrames, horizon, !!opts.runFullHorizon);
  S.f = lastFrame;

  // ---- post-run ----
  for (const a of actions) {
    if (a.status === 'pending' && !a.optional) violate(S, { type: 'ACTION_NEVER_FIRED', unitId: a.unitId, actionId: a.id, intent: a.intent.kind, detail: `${a.action} ${a.unitId} (${a.intent.kind}) never fired` });
  }
  const controlGaps = tracker.finish();
  if (controlGaps.length && !S.failureFrameSnapshot) {
    const g = controlGaps[0];
    const snap = snapshot(S, lastFrame);
    S.failureFrameSnapshot = { frame: g.startFrame, clock: C.formatClock(g.startFrame), violation: Object.assign({ type: 'CONTROL_GAP' }, g), note: 'first control gap (unit/enemy state at end of run)', dp: S.dp, units: snap.units, enemies: snap.enemies };
  }
  const killMargins = [];
  for (const kd of killDeadline) {
    const e = S.enemyById.get(kd.enemyId);
    const killFrame = e ? e.killFrame : null;
    const margin = killFrame != null ? kd.byFrame - killFrame : null;
    const entry = {
      enemyId: kd.enemyId, byFrame: kd.byFrame, killFrame, marginFrames: margin,
      hpRemainingAtDeadline: kd.hpAtDeadline == null ? (e && e.alive ? Math.round(e.hp) : 0) : Math.round(kd.hpAtDeadline),
      overflowDiscarded: e ? Math.round(e.overflowDiscarded) : 0
    };
    killMargins.push(entry);
    if (killFrame == null || margin < 0) {
      const v = { frame: Math.min(kd.byFrame, lastFrame), severity: 'error', type: 'KILL_DEADLINE_MISSED', enemyId: kd.enemyId, detail: `${kd.enemyId} not killed by ${kd.byFrame} (hp left ${entry.hpRemainingAtDeadline})` };
      S.violations.push(v);
      if (!S.failureFrameSnapshot) S.failureFrameSnapshot = Object.assign(snapshot(S, lastFrame), { violation: v });
    }
  }
  let vanguardDpSurplus = 0;
  for (const u of units) if (u.profession === 'PIONEER') vanguardDpSurplus += u.dpProduced - u.dpSpent;
  const maxControlGapFrames = controlGaps.reduce((m, g) => Math.max(m, g.frames), 0);
  const errors = S.violations.filter((v) => v.severity === 'error').length;
  S.compiledTimeline.sort((a, b) => a.frame - b.frame);

  return {
    passed: errors === 0 && S.immuneConflicts.length === 0 && controlGaps.length === 0,
    elapsedMs: now() - t0,
    totalFrames: lastFrame + 1,
    compiledTimeline: S.compiledTimeline,
    deployOrder: S.deployOrder,
    dpCurve: S.dpCurve,
    controlGaps,
    immuneConflicts: S.immuneConflicts,
    violations: S.violations,
    metrics: {
      minDpMargin: S.minDpMargin == null ? stage.initialCost : S.minDpMargin,
      vanguardDpSurplus,
      killMargins,
      maxControlGapFrames
    },
    failureFrameSnapshot: S.failureFrameSnapshot,
    enemySummary: enemies.map((e) => ({
      id: e.id, enemyId: e.enemyId, level: e.level, alive: e.alive, leaked: e.leaked, killFrame: e.killFrame, leakFrame: e.leakFrame,
      hp: Math.round(e.hp), phaseIndex: e.phaseIndex, overflowDiscarded: e.overflowDiscarded, damageBlockedByInvuln: e.damageBlockedByInvuln,
      bursts: e.bursts, burstLog: e.burstLog || [], teleports: e.teleports, absorbedFrames: e.absorbedFrames, barrierOvershootFrames: e.barrierOvershootFrames,
      pos: e.pos.slice(), phaseHistory: e.phaseHistory || []
    })),
    unitSummary: units.map((u) => ({ unitId: u.id, charId: u.charId, deployCount: u.deployCount, hits: u.hits, activations: u.rt.activations, charges: u.rt.charges, deployed: u.deployed, dpProduced: u.dpProduced, dpSpent: u.dpSpent, baseDeployCost: u.baseDeployCost }))
  };
}

module.exports = {
  simulatePlaybook,
  computeRouteEtaFrames,
  compileRoute,
  compileRouteTimeline,
  staticEtaToTile
};
