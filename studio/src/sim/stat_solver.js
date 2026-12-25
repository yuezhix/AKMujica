'use strict';
/**
 * Exact operator panel solver: elite/level interpolation, trust, potential 1..6,
 * contract-module filtering + module stats/trait/talent overrides, skill level
 * 1..10 (M1=8, M2=9, M3=10), factions and overrideTokenKey.
 *
 * Accepts operator records in three tolerant shapes:
 *   1. camelCase normalized records (roster loader / presets),
 *   2. raw DB rows (snake_case + *_json strings, e.g. operator_phases rows),
 *   3. raw gamedata character_table entries (+ optional combat_meta_json).
 */

const { roundHalfToEven } = require('./constants');

function parseMaybeJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_) { return fallback; }
  }
  return v;
}
function pick() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}
function toInt(v, fb) { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : fb; }
function phaseToInt(p) {
  if (typeof p === 'number') return p;
  const m = /(\d+)/.exec(String(p == null ? '' : p));
  return m ? Number(m[1]) : 0;
}
function rarityToInt(r) {
  if (typeof r === 'number') return r;
  const m = /(\d+)/.exec(String(r == null ? '' : r));
  return m ? Number(m[1]) : 0;
}

/** Blackboard array ([{key,value,valueStr}]) or object -> plain object. */
function blackboardToObject(bb) {
  const out = {};
  if (!bb) return out;
  if (Array.isArray(bb)) {
    for (const item of bb) {
      if (!item || item.key == null) continue;
      const vs = item.valueStr;
      out[item.key] = (vs != null && vs !== '' && (item.value === 0 || item.value == null)) ? vs : Number(item.value);
    }
    return out;
  }
  if (typeof bb === 'object') return Object.assign(out, bb);
  return out;
}

// ---------------------------------------------------------------------------
// Record normalization
// ---------------------------------------------------------------------------
function normalizePhase(p, idx) {
  const kf = parseMaybeJson(pick(p.attributesKeyFrames, p.attributes_keyframes_json, p.attributesKeyframes), []);
  return {
    phaseIndex: toInt(pick(p.phaseIndex, p.phase_index), idx),
    maxLevel: toInt(pick(p.maxLevel, p.max_level), kf.length ? kf[kf.length - 1].level : 1),
    rangeId: pick(p.rangeId, p.range_id, null),
    attributesKeyFrames: Array.isArray(kf) ? kf : []
  };
}

function normalizeSkill(s, idx, rawSkillsById, metaSkillsById) {
  const skillId = pick(s.skillId, s.skill_id);
  const levels = parseMaybeJson(pick(s.levels, s.levels_json), []);
  const hidden = parseMaybeJson(pick(s.hiddenBlackboardKeys, s.hidden_blackboard_keys_json), []);
  const rawRef = (skillId && (metaSkillsById[skillId] || rawSkillsById[skillId])) || {};
  return {
    skillId,
    skillIndex: toInt(pick(s.skillIndex, s.skill_index), idx + 1),
    nameZh: pick(s.nameZh, s.name_zh, s.name, levels[0] && levels[0].name, ''),
    spType: pick(s.spType, s.sp_type),
    skillType: pick(s.skillType, s.skill_type),
    levels: Array.isArray(levels) ? levels : [],
    hiddenBlackboardKeys: Array.isArray(hidden) ? hidden : [],
    overrideTokenKey: pick(s.overrideTokenKey, s.override_token_key, rawRef.overrideTokenKey, null),
    unlockCond: pick(s.unlockCond, rawRef.unlockCond, null)
  };
}

function normalizeOperatorRecord(rec) {
  if (!rec || typeof rec !== 'object') throw new TypeError('operatorRecord must be an object');
  const raw = parseMaybeJson(pick(rec.raw_json, rec.rawJson, rec.raw), null) || {};
  const meta = parseMaybeJson(pick(rec.combat_meta_json, rec.combatMetaJson, rec.combat_meta, rec.combatMeta), null) || {};

  const phasesSrc = pick(rec.phases, raw.phases, []);
  const phases = (Array.isArray(phasesSrc) ? phasesSrc : []).map(normalizePhase).sort((a, b) => a.phaseIndex - b.phaseIndex);

  const rawSkillsById = {};
  for (const s of (Array.isArray(raw.skills) ? raw.skills : [])) if (s && s.skillId) rawSkillsById[s.skillId] = s;
  const metaSkillsById = {};
  const metaSkillsArr = Array.isArray(meta.skills_meta) ? meta.skills_meta : (Array.isArray(meta.skills) ? meta.skills : []);
  for (const s of metaSkillsArr) if (s && s.skillId) metaSkillsById[s.skillId] = s;

  const skillsSrc = Array.isArray(rec.skills) ? rec.skills : [];
  const skills = skillsSrc.map((s, i) => normalizeSkill(s, i, rawSkillsById, metaSkillsById)).sort((a, b) => a.skillIndex - b.skillIndex);

  const talentsSrc = Array.isArray(rec.talents) ? rec.talents : [];
  const talents = talentsSrc.map((t, i) => ({
    talentIndex: toInt(pick(t.talentIndex, t.talent_index), i),
    nameZh: pick(t.nameZh, t.name_zh, t.name, ''),
    candidates: parseMaybeJson(pick(t.candidates, t.candidates_json), []) || []
  })).sort((a, b) => a.talentIndex - b.talentIndex);

  const modulesSrc = Array.isArray(rec.modules) ? rec.modules : [];
  const modules = modulesSrc.map((m) => ({
    equipId: pick(m.equipId, m.equip_id, m.uniEquipId),
    typeName: pick(m.typeName, m.type_name, m.typeIcon, ''),
    nameZh: pick(m.nameZh, m.name_zh, m.uniEquipName, ''),
    phases: parseMaybeJson(pick(m.phases, m.phases_json), []) || []
  }));

  return {
    charId: pick(rec.charId, rec.char_id, raw.charId),
    nameZh: pick(rec.nameZh, rec.name_zh, rec.name, raw.name, ''),
    profession: pick(rec.profession, raw.profession, ''),
    subProfessionId: pick(rec.subProfessionId, rec.sub_profession_id, raw.subProfessionId, ''),
    rarity: rarityToInt(pick(rec.rarity, raw.rarity, 0)),
    position: pick(rec.position, raw.position, ''),
    phases,
    potentialRanks: parseMaybeJson(pick(rec.potentialRanks, rec.potential_ranks_json, raw.potentialRanks), []) || [],
    favorKeyFrames: parseMaybeJson(pick(rec.favorKeyFrames, meta.favorKeyFrames, raw.favorKeyFrames), []) || [],
    trait: parseMaybeJson(pick(rec.trait, meta.trait, raw.trait), null),
    factions: {
      nationId: pick(rec.nationId, (rec.factions || {}).nationId, meta.nationId, raw.nationId, null),
      groupId: pick(rec.groupId, (rec.factions || {}).groupId, meta.groupId, raw.groupId, null),
      teamId: pick(rec.teamId, (rec.factions || {}).teamId, meta.teamId, raw.teamId, null),
      subPower: pick(rec.subPower, (rec.factions || {}).subPower, meta.subPower, raw.subPower, null)
    },
    skills,
    talents,
    modules
  };
}

// ---------------------------------------------------------------------------
// Module filtering
// ---------------------------------------------------------------------------
const EXCLUDED_MODULE_PREFIXES = ['ISW-', 'RA-', 'SO-'];

/** Derive branch letter: 'GUA-X' -> 'X', 'GUA-Y' -> 'Y', 'XXX-D' -> 'Δ', 'ISW-A' -> 'α', 'XXX-B' -> 'β'. */
function moduleBranch(typeName) {
  const m = /-([A-Za-zΔαβ]+)$/.exec(String(typeName || ''));
  if (!m) return null;
  const b = m[1].toUpperCase();
  if (b === 'D') return 'Δ';
  if (b === 'A') return 'α';
  if (b === 'B') return 'β';
  return b;
}

/**
 * Drop `ORIGINAL` placeholder badges and non-contract modules (ISW- roguelike,
 * RA- reclamation, SO- garrison); map `*-D` to the Δ branch.
 */
function filterContractModules(modules) {
  const list = Array.isArray(modules) ? modules : [];
  const out = [];
  for (const m0 of list) {
    if (!m0) continue;
    const m = (m0.typeName !== undefined || m0.equipId !== undefined) ? m0 : {
      equipId: pick(m0.equip_id, m0.uniEquipId), typeName: pick(m0.type_name, m0.typeIcon, ''), nameZh: pick(m0.name_zh, ''), phases: parseMaybeJson(m0.phases_json, [])
    };
    const typeName = String(m.typeName || '').trim();
    const upper = typeName.toUpperCase();
    if (!typeName || upper === 'ORIGINAL') continue;
    if (EXCLUDED_MODULE_PREFIXES.some((p) => upper.startsWith(p))) continue;
    out.push(Object.assign({}, m, { typeName, branch: moduleBranch(typeName) }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Interpolation helpers
// ---------------------------------------------------------------------------
const INTEGER_STATS = new Set(['maxHp', 'atk', 'def', 'cost', 'blockCnt', 'respawnTime']);

function interpolateKeyFrames(keyFrames, level, missingAsZero) {
  if (!keyFrames || !keyFrames.length) return {};
  if (keyFrames.length === 1 || level <= keyFrames[0].level) return Object.assign({}, keyFrames[0].data);
  for (let i = 1; i < keyFrames.length; i++) {
    const a = keyFrames[i - 1], b = keyFrames[i];
    if (level <= b.level) {
      const span = b.level - a.level;
      const t = span > 0 ? (level - a.level) / span : 1;
      const out = {};
      const allKeys = new Set([...Object.keys(a.data || {}), ...Object.keys(b.data || {})]);
      for (const k of allKeys) {
        const va = a.data ? a.data[k] : undefined;
        const vb = b.data ? b.data[k] : undefined;
        if (typeof va === 'number' && typeof vb === 'number') {
          const v = va + (vb - va) * t;
          out[k] = INTEGER_STATS.has(k) ? Math.round(v) : v;
        } else if (missingAsZero && (typeof va === 'number' || typeof vb === 'number')) {
          const na = typeof va === 'number' ? va : 0;
          const nb = typeof vb === 'number' ? vb : 0;
          const v = na + (nb - na) * t;
          out[k] = INTEGER_STATS.has(k) ? Math.round(v) : v;
        } else {
          out[k] = vb !== undefined ? vb : va;
        }
      }
      return out;
    }
  }
  return Object.assign({}, keyFrames[keyFrames.length - 1].data);
}

const ATTR_TYPE_MAP = {
  MAX_HP: 'maxHp', ATK: 'atk', DEF: 'def', MAGIC_RESISTANCE: 'magicResistance', COST: 'cost',
  BLOCK_CNT: 'blockCnt', MOVE_SPEED: 'moveSpeed', ATTACK_SPEED: 'attackSpeed', BASE_ATTACK_TIME: 'baseAttackTime',
  RESPAWN_TIME: 'respawnTime', HP_RECOVERY_PER_SEC: 'hpRecoveryPerSec', SP_RECOVERY_PER_SEC: 'spRecoveryPerSec',
  MAX_DEPLOY_COUNT: 'maxDeployCount', MASS_LEVEL: 'massLevel', BASE_FORCE_LEVEL: 'baseForceLevel'
};
const ATTR_TYPE_NUMERIC = ['MAX_HP', 'ATK', 'DEF', 'MAGIC_RESISTANCE', 'COST', 'BLOCK_CNT', 'MOVE_SPEED', 'ATTACK_SPEED', 'BASE_ATTACK_TIME', 'RESPAWN_TIME', 'HP_RECOVERY_PER_SEC', 'SP_RECOVERY_PER_SEC', 'MAX_DEPLOY_COUNT', 'MASS_LEVEL', 'BASE_FORCE_LEVEL'];

const BB_STAT_MAP = {
  max_hp: 'maxHp', atk: 'atk', def: 'def', magic_resistance: 'magicResistance', cost: 'cost',
  block_cnt: 'blockCnt', attack_speed: 'attackSpeed', base_attack_time: 'baseAttackTime', respawn_time: 'respawnTime'
};

function candidateUnlocked(c, elite, level, potRank) {
  const phase = phaseToInt(pick(c.phase, c.unlockCondition && c.unlockCondition.phase, c.unlock_condition && c.unlock_condition.phase, 0));
  const lvl = toInt(pick(c.level, c.unlockCondition && c.unlockCondition.level, c.unlock_condition && c.unlock_condition.level), 1);
  const req = toInt(pick(c.required_potential_rank, c.requiredPotentialRank), 0);
  if (req > potRank) return false;
  if (phase > elite) return false;
  if (phase === elite && lvl > level) return false;
  return true;
}

function selectCandidate(cands, elite, level, potRank) {
  let chosen = null;
  for (const c of (cands || [])) if (c && candidateUnlocked(c, elite, level, potRank)) chosen = c;
  return chosen;
}

// ---------------------------------------------------------------------------
// Build normalization
// ---------------------------------------------------------------------------
function normalizeBuild(op, build) {
  const b = build || {};
  const maxElite = Math.max(0, op.phases.length - 1);
  const elite = Math.min(maxElite, Math.max(0, toInt(b.elite, maxElite)));
  const phase = op.phases[elite] || { maxLevel: 1 };
  const level = Math.min(phase.maxLevel || 1, Math.max(1, toInt(b.level, phase.maxLevel || 1)));
  const potential = b.potential == null ? 6 : Number(b.potential);
  if (!Number.isInteger(potential) || potential < 1 || potential > 6) {
    throw new RangeError(`potential must be an integer 1..6 (got ${b.potential}); normalize 0..5 sources before calling resolveOperatorStats`);
  }
  const trust = Math.min(200, Math.max(0, Number(b.trust == null ? 100 : b.trust)));
  const skillIndices = op.skills.map((s) => s.skillIndex);
  let skillIndex = b.skillIndex == null ? (skillIndices.length ? skillIndices[skillIndices.length - 1] : 1) : toInt(b.skillIndex, 1);
  const maxSkillLevel = elite === 0 ? 4 : (elite === 1 ? 7 : 10);
  const skillLevel = Math.min(maxSkillLevel, Math.max(1, toInt(b.skillLevel, 10)));
  const moduleLevel = Math.min(3, Math.max(0, toInt(b.moduleLevel, b.moduleId ? 3 : 0)));
  return {
    charId: op.charId,
    elite, level, potential, trust, skillIndex, skillLevel,
    moduleId: moduleLevel > 0 ? (b.moduleId || null) : null,
    moduleLevel: b.moduleId ? moduleLevel : 0
  };
}

function findModule(contractModules, moduleId) {
  if (!moduleId) return null;
  const id = String(moduleId);
  return contractModules.find((m) => m.equipId === id) ||
    contractModules.find((m) => m.typeName === id) ||
    contractModules.find((m) => m.branch === id.toUpperCase() || (id === 'D' && m.branch === 'Δ')) || null;
}

// ---------------------------------------------------------------------------
// Main solver
// ---------------------------------------------------------------------------
/**
 * @param {object} operatorRecord  see normalizeOperatorRecord
 * @param {object} build           OperatorBuild { charId, elite, level, potential(1..6), trust, skillIndex, skillLevel(1..10), moduleId, moduleLevel(0..3) }
 * @param {object} [context]       reserved ({ strict })
 * @returns ResolvedOperatorStats
 */
function resolveOperatorStats(operatorRecord, build, context) {
  void context;
  const op = normalizeOperatorRecord(operatorRecord);
  if (!op.phases.length) throw new Error(`operator ${op.charId} has no phases/attributesKeyFrames`);
  const b = normalizeBuild(op, build);
  const potRank = b.potential - 1;

  // 1) phase + level interpolation
  const phase = op.phases[b.elite];
  const stats = interpolateKeyFrames(phase.attributesKeyFrames, b.level);

  // 2) trust (favorKeyFrames level 0..50 <=> trust 0..100%; capped at 100%)
  if (op.favorKeyFrames.length) {
    const maxFavorLevel = op.favorKeyFrames[op.favorKeyFrames.length - 1].level || 50;
    const favorLevel = Math.min(100, b.trust) / 100 * maxFavorLevel;
    const fav = interpolateKeyFrames(op.favorKeyFrames, favorLevel, true);
    for (const k of ['maxHp', 'atk', 'def', 'magicResistance', 'attackSpeed']) {
      if (typeof fav[k] === 'number' && fav[k]) stats[k] = (stats[k] || 0) + (INTEGER_STATS.has(k) ? Math.round(fav[k]) : fav[k]);
    }
  }

  // 3) potential deltas (rank i applies at potential i + 2)
  const potentialTalentUps = [];
  for (let p = 2; p <= b.potential; p++) {
    const rank = op.potentialRanks[p - 2];
    if (!rank) continue;
    const mods = rank.buff && rank.buff.attributes && rank.buff.attributes.attributeModifiers;
    if (Array.isArray(mods) && mods.length) {
      for (const m of mods) {
        let t = m.attributeType;
        if (typeof t === 'number') t = ATTR_TYPE_NUMERIC[t];
        const key = ATTR_TYPE_MAP[t];
        if (!key) continue;
        const formula = m.formulaItem == null ? 'ADDITION' : m.formulaItem;
        if (formula === 'ADDITION' || formula === 0) stats[key] = (stats[key] || 0) + Number(m.value || 0);
        else if (formula === 'MULTIPLIER' || formula === 1) stats[key] = (stats[key] || 0) * (1 + Number(m.value || 0));
      }
    } else {
      potentialTalentUps.push({ potential: p, description: rank.description || '' });
    }
  }
  const costAfterPot = stats.cost;

  // 4) talents (base candidates honour phase/level/potential)
  const talents = op.talents.map((t) => {
    const c = selectCandidate(t.candidates, b.elite, b.level, potRank);
    return { talentIndex: t.talentIndex, nameZh: t.nameZh || (c && c.name) || '', blackboard: c ? blackboardToObject(c.blackboard) : {}, unlocked: !!c, source: 'base' };
  });

  // 5) trait
  let traitBlackboard = {};
  if (op.trait) {
    const cands = op.trait.candidates || (Array.isArray(op.trait) ? op.trait : null);
    const c = cands ? selectCandidate(cands, b.elite, b.level, potRank) : null;
    if (c) traitBlackboard = blackboardToObject(c.blackboard);
  }

  // 6) module (contract-filtered) stats & trait/talent overrides
  const contractModules = filterContractModules(op.modules);
  let activeModule = null;
  if (b.moduleId && b.moduleLevel > 0) {
    const mod = findModule(contractModules, b.moduleId);
    if (mod && b.elite === 2) {
      const ph = (mod.phases || []).find((x) => toInt(pick(x.equip_level, x.equipLevel), 0) === b.moduleLevel) || mod.phases[b.moduleLevel - 1];
      if (ph) {
        const attr = blackboardToObject(pick(ph.attribute_blackboard, ph.attributeBlackboard, []));
        for (const [k, v] of Object.entries(attr)) {
          const key = BB_STAT_MAP[k];
          if (key && typeof v === 'number') stats[key] = (stats[key] || 0) + v;
        }
        for (const part of (ph.parts || [])) {
          const target = String(part.target || '');
          if (target.startsWith('TRAIT') || target === 'DISPLAY') {
            const c = selectCandidate(part.trait_candidates || part.traitCandidates || [], 2, b.level, potRank) || null;
            if (c) Object.assign(traitBlackboard, blackboardToObject(c.blackboard));
          }
          if (target.startsWith('TALENT')) {
            const cands = part.talent_candidates || part.talentCandidates || [];
            const byIdx = new Map();
            for (const c of cands) {
              const uc = c.unlock_condition || c.unlockCondition || {};
              const probe = { phase: pick(uc.phase, 2), level: pick(uc.level, 1), required_potential_rank: pick(c.required_potential_rank, c.requiredPotentialRank, 0) };
              if (candidateUnlocked(probe, 2, b.level, potRank)) byIdx.set(toInt(pick(c.talent_index, c.talentIndex), -1), c);
            }
            for (const [idx, c] of byIdx) {
              const bb = blackboardToObject(c.blackboard);
              const t = talents.find((x) => x.talentIndex === idx);
              if (t) { Object.assign(t.blackboard, bb); t.source = 'module'; t.unlocked = true; }
              else talents.push({ talentIndex: idx, nameZh: c.name || 'module-extra', blackboard: bb, unlocked: true, source: 'module' });
            }
          }
        }
        activeModule = { equipId: mod.equipId, typeName: mod.typeName, branch: mod.branch, nameZh: mod.nameZh, level: b.moduleLevel };
      }
    }
  }

  // 7) skill level
  let skill = op.skills.find((s) => s.skillIndex === b.skillIndex) || op.skills[b.skillIndex - 1] || null;
  let spType = null, skillType = null, spInit = 0, spCost = 0, durationSec = 0, maxChargeTime = 1, skillBlackboard = {}, hiddenKeys = [];
  if (skill && skill.levels.length) {
    const lv = skill.levels[Math.min(skill.levels.length, b.skillLevel) - 1];
    const sp = pick(lv.sp_data, lv.spData, {});
    spType = pick(sp.spType, skill.spType, null);
    skillType = pick(lv.skill_type, lv.skillType, skill.skillType, null);
    spInit = Number(pick(sp.initSp, sp.init_sp, 0));
    spCost = Number(pick(sp.spCost, sp.sp_cost, 0));
    maxChargeTime = Math.max(1, Number(pick(sp.maxChargeTime, sp.max_charge_time, 1)) || 1);
    durationSec = Number(pick(lv.duration, 0));
    skillBlackboard = blackboardToObject(lv.blackboard);
  } else if (skill) {
    spType = skill.spType; skillType = skill.skillType;
  }
  if (skill) hiddenKeys = skill.hiddenBlackboardKeys.map((h) => (typeof h === 'string' ? h : h && h.key)).filter(Boolean);

  const intOr = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    charId: op.charId,
    nameZh: op.nameZh,
    profession: op.profession,
    subProfessionId: op.subProfessionId,
    rarity: op.rarity,
    position: op.position,
    maxHp: intOr(stats.maxHp, 0),
    atk: intOr(stats.atk, 0),
    def: intOr(stats.def, 0),
    magicResistance: intOr(stats.magicResistance, 0),
    cost: roundHalfToEven(intOr(costAfterPot, 0)),
    blockCnt: intOr(stats.blockCnt, 1),
    baseAttackTime: intOr(stats.baseAttackTime, 1),
    attackSpeed: intOr(stats.attackSpeed, 100),
    respawnTime: intOr(stats.respawnTime, 70),
    skillId: skill ? skill.skillId : null,
    skillName: skill ? skill.nameZh : null,
    spType,
    skillType,
    spInit,
    spCost,
    durationSec,
    maxChargeTime,
    skillBlackboard,
    hiddenBlackboardKeys: hiddenKeys,
    factions: Object.assign({}, op.factions),
    activeModule,
    overrideTokenKey: skill ? skill.overrideTokenKey : null,
    build: b,
    // extensions consumed by forward_sim auras / presets
    talents,
    trait: traitBlackboard,
    rangeId: phase.rangeId,
    potentialTalentUps
  };
}

module.exports = {
  resolveOperatorStats,
  filterContractModules,
  normalizeOperatorRecord,
  normalizeBuild,
  interpolateKeyFrames,
  blackboardToObject,
  moduleBranch,
  parseMaybeJson
};
