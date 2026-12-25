'use strict';
/**
 * Hot-update overlay layer for Mujica CC Studio:
 *  - Custom / hot-updated operators (`userdata/custom_operators.json` + preset cards)
 *    merged into `db:list-operators`, `db:get-operator-bundle`, `db:search-entities`,
 *    `sim:resolve-operator-stats`, and simulation/roster hydration.
 *  - Incremental enemy definitions (`userdata/custom_enemies.json`, from `.akpack` `enemies`
 *    or raw `enemy_database.json` slices) merged into `getEnemy`, `level_*.json` parsing,
 *    `db:get-stage-bundle`, and `db:search-entities`.
 *  - Priority offline `.webp` icon resolution (`userdata/assets/{avatars,skills,enemies}/`
 *    first, bundled `resources/` fallback) + validated `.akpack` icon unpacking.
 *  - Base `akmujica_client.db` candidate validation (SQLite integrity, required tables,
 *    and byte-level privacy gate) for safe single-file hot replacement.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const sim = require('../sim');
const {
  ASSET_KINDS,
  MAX_ASSET_TOTAL_BYTES,
  validateAssetEntry,
} = require('./akpack');
const { writeFileAtomic, toNativePath } = require('./userdata_store');

const PROFESSION_ZH = Object.freeze({
  PIONEER: '先锋',
  WARRIOR: '近卫',
  TANK: '重装',
  SNIPER: '狙击',
  CASTER: '术师',
  MEDIC: '医疗',
  SUPPORT: '辅助',
  SPECIAL: '特种',
  TOKEN: '召唤物',
  TRAP: '装置',
});

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const REQUIRED_CLIENT_DB_TABLES = Object.freeze([
  'client_meta',
  'operators',
  'operator_phases',
  'operator_skills',
  'operator_talents',
  'operator_modules',
  'enemies',
  'stages',
  'ranges',
  'crisis_v2_seasons',
  'crisis_v2_runes',
  'fts_search_index',
]);
const CLIENT_DB_PRIVACY_PATTERNS = Object.freeze([
  { label: 'bilibili.com', re: /bilibili\.com/i },
  { label: 'b23.tv', re: /b23\.tv/i },
  { label: 'space.bilibili', re: /space\.bilibili/i },
  { label: 'bvid', re: /BV1[0-9A-Za-z]{9}/ },
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
}

function safeJsonParse(v, fallback) {
  if (v == null || v === '') return fallback;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (_) { return fallback; }
}

function unwrapMValue(v, fallback) {
  if (v === undefined || v === null) return fallback;
  if (isPlainObject(v) && ('m_value' in v || 'm_defined' in v)) {
    if (v.m_defined === false) return fallback;
    return v.m_value !== undefined ? v.m_value : fallback;
  }
  return v;
}

// ---------------------------------------------------------------------------
// 1. Custom / Hot-Updated Operators Overlay
// ---------------------------------------------------------------------------

function synthesizePotentialsFromPreset(potList) {
  const ranks = [];
  for (const p of (Array.isArray(potList) ? potList : [])) {
    if (!isPlainObject(p)) continue;
    const mods = [];
    if (Number.isFinite(Number(p.cost))) mods.push({ attributeType: 'COST', value: Number(p.cost) });
    if (Number.isFinite(Number(p.atk))) mods.push({ attributeType: 'ATK', value: Number(p.atk) });
    if (Number.isFinite(Number(p.maxHp))) mods.push({ attributeType: 'MAX_HP', value: Number(p.maxHp) });
    if (Number.isFinite(Number(p.def))) mods.push({ attributeType: 'DEF', value: Number(p.def) });
    if (Number.isFinite(Number(p.attackSpeed))) mods.push({ attributeType: 'ATTACK_SPEED', value: Number(p.attackSpeed) });
    if (Number.isFinite(Number(p.respawnTime))) mods.push({ attributeType: 'RESPAWN_TIME', value: Number(p.respawnTime) });
    if (mods.length) {
      ranks.push({
        type: 'BUFF',
        buff: { attributes: { attributeModifiers: mods } },
      });
    } else {
      ranks.push({ type: 'CUSTOM', description: p.talentUp ? `天赋强化 +${p.talentUp}` : '' });
    }
  }
  return ranks;
}

function synthesizePhasesFromPreset(card) {
  const base = isPlainObject(card.base) ? card.base : {};
  const rarity = Number(card.rarity || 6);
  const maxLv = Number(base.level) || (rarity >= 6 ? 90 : (rarity === 5 ? 80 : 70));
  const stats = {
    maxHp: Number(base.maxHp || 1500),
    atk: Number(base.atk || 500),
    def: Number(base.def || 200),
    magicResistance: Number(base.magicResistance || 0),
    cost: Number(base.cost || 15),
    blockCnt: Number(base.blockCnt != null ? base.blockCnt : (String(card.position || '').toUpperCase() === 'RANGED' ? 1 : 2)),
    moveSpeed: 1,
    attackSpeed: Number(base.attackSpeed || 100),
    baseAttackTime: Number(base.baseAttackTime || 1.2),
    respawnTime: Number(base.respawnTime || 70),
    hpRecoveryPerSec: 0,
    spRecoveryPerSec: 1,
    maxDeployCount: 1,
    massLevel: 0,
    baseForceLevel: 0,
  };
  const rangeId = card.rangeId || (card.combat && card.combat.rangeId) || null;
  const e0Max = rarity >= 6 ? 50 : 45;
  const e1Max = rarity >= 6 ? 80 : 70;
  return [
    { phaseIndex: 0, phase_index: 0, maxLevel: e0Max, max_level: e0Max, rangeId, range_id: rangeId, attributesKeyFrames: [{ level: 1, data: stats }, { level: e0Max, data: stats }], evolveCost: [] },
    { phaseIndex: 1, phase_index: 1, maxLevel: e1Max, max_level: e1Max, rangeId, range_id: rangeId, attributesKeyFrames: [{ level: 1, data: stats }, { level: e1Max, data: stats }], evolveCost: [] },
    { phaseIndex: 2, phase_index: 2, maxLevel: maxLv, max_level: maxLv, rangeId, range_id: rangeId, attributesKeyFrames: [{ level: 1, data: stats }, { level: maxLv, data: stats }], evolveCost: [] },
  ];
}

function synthesizeSkillsFromPreset(card) {
  const skillsObj = isPlainObject(card.skills) ? card.skills : {};
  const entries = Object.entries(skillsObj)
    .map(([k, v]) => [Number(k), v])
    .filter(([idx, v]) => Number.isFinite(idx) && isPlainObject(v))
    .sort((a, b) => a[0] - b[0]);

  return entries.map(([skillIndex, sk]) => {
    const bbArr = Array.isArray(sk.blackboard)
      ? sk.blackboard
      : Object.entries(sk.blackboard || {}).map(([key, val]) => (
        typeof val === 'string' && !Number.isFinite(Number(val))
          ? { key, value: 0, valueStr: val }
          : { key, value: Number(val), valueStr: null }
      ));
    const lvEntry = {
      name: sk.name || sk.nameZh || `技能${skillIndex}`,
      rangeId: sk.rangeId || null,
      description: sk.description || '',
      skillType: sk.skillType || 'MANUAL',
      duration: sk.durationSec != null ? Number(sk.durationSec) : (sk.duration != null ? Number(sk.duration) : 15),
      spData: {
        spType: sk.spType || 'INCREASE_WITH_TIME',
        maxChargeTime: Number(sk.maxChargeTime || 1),
        spCost: Number(sk.spCost != null ? sk.spCost : 30),
        initSp: Number(sk.spInit != null ? sk.spInit : 0),
        increment: 1,
      },
      blackboard: bbArr,
    };
    const levels = Array.from({ length: 10 }, () => Object.assign({}, lvEntry));
    const sid = sk.skillId || `skchr_${String(card.charId || card.presetId || 'custom').replace(/^char_\d+_/, '')}_${skillIndex}`;
    return {
      skillId: sid,
      skill_id: sid,
      skillIndex,
      skill_index: skillIndex,
      nameZh: lvEntry.name,
      name_zh: lvEntry.name,
      spType: lvEntry.spData.spType,
      sp_type: lvEntry.spData.spType,
      skillType: lvEntry.skillType,
      skill_type: lvEntry.skillType,
      rangeId: lvEntry.rangeId,
      levels,
      hiddenBlackboardKeys: [],
      overrideTokenKey: sk.overrideTokenKey || null,
      override_token_key: sk.overrideTokenKey || null,
      unlockCond: null,
    };
  });
}

/**
 * Normalize either a full operator bundle (e.g. from `export_akpack_delta.py` or `client_db`)
 * OR a lightweight `operatorPresets` card into the exact dual-shape operator bundle used by
 * `db:get-operator-bundle`, `db:list-operators`, and `sim.statSolver.resolveOperatorStats`.
 */
function normalizeCustomOperatorRecord(raw, sourceTag = 'hotfix') {
  if (!isPlainObject(raw)) return null;
  const opNode = isPlainObject(raw.operator) ? raw.operator : {};
  const charId = String(raw.charId || raw.char_id || opNode.charId || raw.presetId || '').trim();
  if (!charId) return null;

  const isPresetOnly = !Array.isArray(raw.phases) && isPlainObject(raw.base);
  const nameZh = String(raw.nameZh || raw.name_zh || opNode.nameZh || raw.name || charId).trim();
  const nameEn = String(raw.nameEn || raw.name_en || opNode.nameEn || '').trim();
  const appellation = String(raw.appellation || opNode.appellation || '').trim();
  const profession = String(raw.profession || opNode.profession || 'WARRIOR').toUpperCase();
  const subProfessionId = String(raw.subProfessionId || raw.sub_profession_id || opNode.subProfessionId || '').trim();
  const rarity = Number.isFinite(Number(raw.rarity != null ? raw.rarity : opNode.rarity))
    ? Number(raw.rarity != null ? raw.rarity : opNode.rarity)
    : 6;
  const position = String(raw.position || opNode.position || (['SNIPER', 'CASTER', 'MEDIC', 'SUPPORT'].includes(profession) ? 'RANGED' : 'MELEE')).toUpperCase();
  const isNotObtainable = Boolean(raw.isNotObtainable || raw.is_not_obtainable || opNode.isNotObtainable);
  const tags = Array.isArray(raw.tags)
    ? raw.tags.slice()
    : (Array.isArray(opNode.tags) ? opNode.tags.slice() : safeJsonParse(raw.tag_list_json, []));

  const combatMeta = isPlainObject(raw.combatMeta)
    ? Object.assign({}, raw.combatMeta)
    : (isPlainObject(opNode.combatMeta) ? Object.assign({}, opNode.combatMeta) : safeJsonParse(raw.combat_meta_json, {}) || {});

  const factions = Object.assign(
    { nationId: null, groupId: null, teamId: null, subPower: null },
    combatMeta.nationId || combatMeta.groupId || combatMeta.teamId
      ? { nationId: combatMeta.nationId || null, groupId: combatMeta.groupId || null, teamId: combatMeta.teamId || null, subPower: combatMeta.subPower || null }
      : {},
    opNode.factions || {},
    raw.factions || {}
  );

  let phases = Array.isArray(raw.phases)
    ? raw.phases.map((p, idx) => ({
      phaseIndex: Number(p.phaseIndex != null ? p.phaseIndex : (p.phase_index != null ? p.phase_index : idx)),
      phase_index: Number(p.phaseIndex != null ? p.phaseIndex : (p.phase_index != null ? p.phase_index : idx)),
      maxLevel: Number(p.maxLevel || p.max_level || 90),
      max_level: Number(p.maxLevel || p.max_level || 90),
      rangeId: p.rangeId || p.range_id || null,
      range_id: p.rangeId || p.range_id || null,
      attributesKeyFrames: safeJsonParse(p.attributesKeyFrames || p.attributes_keyframes_json, []),
      evolveCost: safeJsonParse(p.evolveCost || p.evolve_cost_json, []),
    }))
    : (isPresetOnly ? synthesizePhasesFromPreset(raw) : []);

  if (!phases.length) {
    phases = synthesizePhasesFromPreset({ charId, rarity, position, base: raw.base || {} });
  }

  const skills = Array.isArray(raw.skills)
    ? raw.skills.map((s, idx) => ({
      skillId: s.skillId || s.skill_id || `sk_${charId}_${idx + 1}`,
      skill_id: s.skillId || s.skill_id || `sk_${charId}_${idx + 1}`,
      skillIndex: Number(s.skillIndex != null ? s.skillIndex : (s.skill_index != null ? s.skill_index : idx + 1)),
      skill_index: Number(s.skillIndex != null ? s.skillIndex : (s.skill_index != null ? s.skill_index : idx + 1)),
      nameZh: s.nameZh || s.name_zh || s.name || `技能${idx + 1}`,
      name_zh: s.nameZh || s.name_zh || s.name || `技能${idx + 1}`,
      spType: s.spType || s.sp_type || 'INCREASE_WITH_TIME',
      sp_type: s.spType || s.sp_type || 'INCREASE_WITH_TIME',
      skillType: s.skillType || s.skill_type || 'MANUAL',
      skill_type: s.skillType || s.skill_type || 'MANUAL',
      rangeId: s.rangeId || s.range_id || null,
      levels: safeJsonParse(s.levels || s.levels_json, []),
      hiddenBlackboardKeys: safeJsonParse(s.hiddenBlackboardKeys || s.hidden_blackboard_keys_json, []),
      overrideTokenKey: s.overrideTokenKey || s.override_token_key || null,
      override_token_key: s.overrideTokenKey || s.override_token_key || null,
      unlockCond: s.unlockCond || null,
    }))
    : (isPlainObject(raw.skills) ? synthesizeSkillsFromPreset(raw) : []);

  const talents = Array.isArray(raw.talents)
    ? raw.talents.map((t, idx) => ({
      talentIndex: Number(t.talentIndex != null ? t.talentIndex : (t.talent_index != null ? t.talent_index : idx)),
      talent_index: Number(t.talentIndex != null ? t.talentIndex : (t.talent_index != null ? t.talent_index : idx)),
      nameZh: t.nameZh || t.name_zh || t.name || '',
      name_zh: t.nameZh || t.name_zh || t.name || '',
      candidates: safeJsonParse(t.candidates || t.candidates_json, []),
      hiddenBlackboardKeys: safeJsonParse(t.hiddenBlackboardKeys || t.hidden_blackboard_keys_json, []),
    }))
    : [];

  const rawModules = Array.isArray(raw.allModules) ? raw.allModules : (Array.isArray(raw.modules) ? raw.modules : []);
  const allModules = rawModules.map((m) => ({
    equipId: m.equipId || m.equip_id,
    equip_id: m.equipId || m.equip_id,
    typeName: m.typeName || m.type_name || '',
    type_name: m.typeName || m.type_name || '',
    nameZh: m.nameZh || m.name_zh || '',
    name_zh: m.nameZh || m.name_zh || '',
    isContractValid: m.isContractValid !== undefined ? Boolean(m.isContractValid) : Boolean(m.is_contract_valid),
    branch: m.branch || m.module_branch || null,
    phases: safeJsonParse(m.phases || m.phases_json, []),
    hiddenBlackboardKeys: safeJsonParse(m.hiddenBlackboardKeys || m.hidden_blackboard_keys_json, []),
  }));
  const contractModules = sim.statSolver.filterContractModules(allModules);

  let potentialRanks = safeJsonParse(raw.potentialRanks || raw.potential_ranks_json || opNode.potentialRanks, null);
  if (!Array.isArray(potentialRanks)) {
    potentialRanks = Array.isArray(raw.potentials) ? synthesizePotentialsFromPreset(raw.potentials) : [];
  }

  let favorKeyFrames = safeJsonParse(raw.favorKeyFrames || opNode.favorKeyFrames || combatMeta.favorKeyFrames, null);
  if (!Array.isArray(favorKeyFrames)) {
    if (isPlainObject(raw.trustBonus) && Object.keys(raw.trustBonus).length) {
      favorKeyFrames = [{ level: 0, data: {} }, { level: 50, data: Object.assign({}, raw.trustBonus) }];
    } else {
      favorKeyFrames = [];
    }
  }

  const rawAliases = Array.isArray(raw.aliases) ? raw.aliases : [];
  const aliases = rawAliases.map((a) => (
    typeof a === 'string'
      ? { alias: a, aliasType: 'slang' }
      : { alias: String((a && a.alias) || '').trim(), aliasType: (a && (a.aliasType || a.alias_type)) || 'slang' }
  )).filter((a) => a.alias);
  if (!aliases.some((a) => a.alias === nameZh)) {
    aliases.unshift({ alias: nameZh, aliasType: 'official_zh' });
  }
  if (nameEn && !aliases.some((a) => a.alias.toLowerCase() === nameEn.toLowerCase())) {
    aliases.push({ alias: nameEn, aliasType: 'official_en' });
  }

  const summons = Array.isArray(raw.summons) ? raw.summons : [];
  const mechanics = Array.isArray(raw.mechanics) ? raw.mechanics : [];
  const trait = raw.trait || opNode.trait || combatMeta.trait || null;

  const operator = {
    charId,
    baseCharId: raw.baseCharId || raw.base_char_id || opNode.baseCharId || null,
    nameZh,
    nameEn,
    appellation,
    profession,
    subProfessionId,
    rarity,
    position,
    isNotObtainable,
    tags,
    factions,
    potentialRanks,
    favorKeyFrames,
    trait,
    combatMeta,
    source: raw.source || sourceTag,
  };

  return {
    charId,
    char_id: charId,
    baseCharId: operator.baseCharId,
    nameZh,
    name_zh: nameZh,
    nameEn,
    appellation,
    profession,
    subProfessionId,
    sub_profession_id: subProfessionId,
    rarity,
    position,
    isNotObtainable,
    tags,
    factions,
    potentialRanks,
    favorKeyFrames,
    trait,
    combatMeta,
    operator,
    phases,
    skills,
    talents,
    modules: contractModules,
    contractModules,
    allModules,
    summons,
    mechanics,
    aliases,
    source: raw.source || sourceTag,
    preset: isPresetOnly ? Object.assign({}, raw) : (raw.preset || null),
  };
}

function buildOperatorSummary(bundle) {
  if (!bundle) return null;
  const op = bundle.operator || bundle;
  return {
    charId: op.charId || bundle.charId,
    baseCharId: op.baseCharId || null,
    nameZh: op.nameZh || bundle.nameZh || op.charId,
    nameEn: op.nameEn || bundle.nameEn || '',
    appellation: op.appellation || '',
    profession: op.profession || bundle.profession || 'WARRIOR',
    subProfessionId: op.subProfessionId || bundle.subProfessionId || '',
    rarity: Number(op.rarity != null ? op.rarity : (bundle.rarity || 6)),
    position: op.position || bundle.position || 'MELEE',
    isNotObtainable: Boolean(op.isNotObtainable),
    tags: Array.isArray(op.tags) ? op.tags : (Array.isArray(bundle.tags) ? bundle.tags : []),
    source: op.source || bundle.source || 'hotfix',
  };
}

function filterOperatorSummaries(list, filter = {}) {
  if (!filter || typeof filter !== 'object' || Object.keys(filter).length === 0) {
    return list.slice();
  }
  const q = filter.query ? String(filter.query).trim().toLowerCase() : '';
  return list.filter((op) => {
    if (filter.profession && op.profession !== String(filter.profession).toUpperCase()) return false;
    if (filter.subProfessionId && op.subProfessionId !== filter.subProfessionId) return false;
    if (filter.position && op.position !== String(filter.position).toUpperCase()) return false;
    if (filter.rarity != null && op.rarity !== Number(filter.rarity)) return false;
    if (filter.obtainableOnly && op.isNotObtainable) return false;
    if (q && !(
      String(op.nameZh || '').toLowerCase().includes(q)
      || String(op.nameEn || '').toLowerCase().includes(q)
      || String(op.charId || '').toLowerCase().includes(q)
    )) return false;
    return true;
  });
}

function mergeOperatorsList(dbOps, customOpsMap, presetCards, filter = {}) {
  const byId = new Map();
  for (const op of (Array.isArray(dbOps) ? dbOps : [])) {
    if (op && op.charId) byId.set(op.charId, op);
  }
  // Custom full/hotfix operators override or extend DB
  for (const raw of Object.values(customOpsMap || {})) {
    const norm = normalizeCustomOperatorRecord(raw, 'hotfix');
    if (norm) byId.set(norm.charId, buildOperatorSummary(norm));
  }
  // Preset-only operators not already in DB or custom_operators
  const presetsArr = Array.isArray(presetCards) ? presetCards : Object.values(presetCards || {});
  for (const card of presetsArr) {
    if (!isPlainObject(card)) continue;
    const cid = card.charId || card.presetId;
    if (!cid || byId.has(cid)) continue;
    const norm = normalizeCustomOperatorRecord(card, 'preset');
    if (norm) byId.set(norm.charId, buildOperatorSummary(norm));
  }
  const merged = [...byId.values()].sort((a, b) => (b.rarity - a.rarity) || String(a.charId).localeCompare(String(b.charId)));
  return filterOperatorSummaries(merged, filter);
}

function resolveOperatorBundleWithOverlay(charId, clientDb, customOpsMap, presetGetter) {
  if (!charId) return null;
  const preset = typeof presetGetter === 'function' ? presetGetter(charId) : null;
  if (customOpsMap && customOpsMap[charId]) {
    const norm = normalizeCustomOperatorRecord(customOpsMap[charId], 'hotfix');
    if (norm) return Object.assign({}, norm, { preset: preset || norm.preset || null });
  }
  const dbBundle = clientDb && typeof clientDb.getOperatorBundle === 'function'
    ? clientDb.getOperatorBundle(charId)
    : null;
  if (dbBundle) {
    return Object.assign({}, dbBundle, { preset: preset || dbBundle.preset || null });
  }
  if (preset) {
    const norm = normalizeCustomOperatorRecord(preset, 'preset');
    if (norm) return Object.assign({}, norm, { preset });
  }
  return null;
}

function resolveOperatorStatsWithOverlay(charId, build, clientDb, customOpsMap, presetGetter) {
  if (!charId) return null;
  if (customOpsMap && customOpsMap[charId]) {
    const norm = normalizeCustomOperatorRecord(customOpsMap[charId], 'hotfix');
    if (norm) return sim.statSolver.resolveOperatorStats(norm, build || {});
  }
  if (clientDb && typeof clientDb.resolveOperatorStatsCached === 'function') {
    const resolved = clientDb.resolveOperatorStatsCached(charId, build || {});
    if (resolved) return resolved;
  }
  const preset = typeof presetGetter === 'function' ? presetGetter(charId) : sim.presets.getPreset(charId);
  if (preset) {
    return sim.presets.resolvePresetStats(charId, build || {});
  }
  return null;
}

// ---------------------------------------------------------------------------
// 2. Incremental Enemy Overlay (`enemy_database.json` & `.akpack.enemies`)
// ---------------------------------------------------------------------------

function normalizeEnemyImmunities(rawImm, baseAttrs) {
  const out = {};
  const src = isPlainObject(rawImm) ? rawImm : {};
  const a = isPlainObject(baseAttrs) ? baseAttrs : {};
  const pairs = [
    ['sleep', 'sleepImmune'],
    ['stun', 'stunImmune'],
    ['frozen', 'frozenImmune'],
    ['silence', 'silenceImmune'],
    ['levitate', 'levitateImmune'],
    ['attract', 'attractImmune'],
    ['teleport', 'teleportImmune'],
    ['palsy', 'palsyImmune'],
    ['feared', 'fearedImmune'],
    ['groundBound', 'groundBoundImmune'],
    ['disarmedCombat', 'disarmedCombatImmune'],
    ['isolate', 'isolateImmune'],
  ];
  for (const [shortK, longK] of pairs) {
    const val = Boolean(src[shortK] || src[longK] || a[longK] || a[shortK]);
    out[shortK] = val;
    out[longK] = val;
  }
  return out;
}

function unwrapAttributesMap(rawAttrs) {
  const out = {};
  if (!isPlainObject(rawAttrs)) return out;
  for (const [k, v] of Object.entries(rawAttrs)) {
    const val = unwrapMValue(v, undefined);
    if (val !== undefined) out[k] = val;
  }
  return out;
}

function normalizeEnemyLevelEntry(rawEntry, idx, prevLevel) {
  if (!isPlainObject(rawEntry)) return null;
  const ed = isPlainObject(rawEntry.enemyData) ? rawEntry.enemyData : rawEntry;
  const prevAttrs = prevLevel && isPlainObject(prevLevel.attributes) ? prevLevel.attributes : {};
  const curAttrs = unwrapAttributesMap(ed.attributes);
  const attributes = Object.assign({}, prevAttrs, curAttrs);

  const rangeRadiusRaw = unwrapMValue(ed.rangeRadius, undefined);
  const rangeRadius = rangeRadiusRaw !== undefined
    ? Number(rangeRadiusRaw)
    : (prevLevel && prevLevel.rangeRadius != null ? Number(prevLevel.rangeRadius) : 0);
  const applyWay = unwrapMValue(ed.applyWay, prevLevel ? prevLevel.applyWay : 'MELEE');
  const motion = unwrapMValue(ed.motion, prevLevel ? prevLevel.motion : 'WALK');
  const lifePointReduce = unwrapMValue(ed.lifePointReduce, prevLevel ? prevLevel.lifePointReduce : 1);
  const notCountInTotal = Boolean(unwrapMValue(ed.notCountInTotal, prevLevel ? prevLevel.notCountInTotal : false));
  const name = unwrapMValue(ed.name, prevLevel ? prevLevel.name : null);
  const levelType = unwrapMValue(ed.levelType, prevLevel ? prevLevel.levelType : null);

  return {
    level: Number(rawEntry.level != null ? rawEntry.level : idx),
    name,
    levelType,
    applyWay: applyWay != null ? String(applyWay) : 'MELEE',
    motion: motion != null ? String(motion) : 'WALK',
    lifePointReduce: Number.isFinite(Number(lifePointReduce)) ? Number(lifePointReduce) : 1,
    rangeRadius: Number.isFinite(rangeRadius) ? rangeRadius : 0,
    notCountInTotal,
    attributes,
    talentBlackboard: ed.talentBlackboard || (prevLevel && prevLevel.talentBlackboard) || [],
  };
}

function normalizeEnemyRecord(raw, keyFallback = null, sourceTag = 'hotfix') {
  if (!isPlainObject(raw)) return null;

  // Shape A: Raw Arknights enemy_database entry { Key, Value: [{ level, enemyData }] }
  if (raw.Key && Array.isArray(raw.Value)) {
    const enemyId = String(raw.Key).trim();
    const levelsStats = [];
    let prev = null;
    for (let i = 0; i < raw.Value.length; i++) {
      const lv = normalizeEnemyLevelEntry(raw.Value[i], i, prev);
      if (lv) { levelsStats.push(lv); prev = lv; }
    }
    const lv0 = levelsStats[0] || { attributes: {}, rangeRadius: 0, applyWay: 'MELEE' };
    const attrs = Object.assign({}, lv0.attributes || {});
    const levelMap = { 0: 'NORMAL', 1: 'ELITE', 2: 'BOSS', NORMAL: 'NORMAL', ELITE: 'ELITE', BOSS: 'BOSS' };
    const rawLvType = lv0.levelType != null ? String(lv0.levelType).toUpperCase() : 'NORMAL';
    const enemyLevel = levelMap[rawLvType] || levelMap[lv0.levelType] || 'NORMAL';
    const nameZh = String(lv0.name || enemyId);
    const immunities = normalizeEnemyImmunities({}, attrs);
    return {
      enemyId,
      nameZh,
      name: nameZh,
      enemyLevel,
      level: enemyLevel,
      races: [],
      massLevel: Number(attrs.massLevel || 0),
      tauntLevel: Number(attrs.tauntLevel || 0),
      immunities,
      levelsStats,
      attributes: attrs,
      combatMeta: {
        applyWay: lv0.applyWay || 'MELEE',
        motion: lv0.motion || 'WALK',
        lifePointReduce: lv0.lifePointReduce || 1,
        rangeRadius: lv0.rangeRadius || 0,
        notCountInTotal: Boolean(lv0.notCountInTotal),
      },
      source: sourceTag,
    };
  }

  // Shape B: Normalized Mujica enemy record
  const enemyId = String(raw.enemyId || raw.enemy_id || raw.id || keyFallback || '').trim();
  if (!enemyId) return null;

  let levelsStats = safeJsonParse(raw.levelsStats || raw.levels_stats || raw.levels_stats_json, null);
  if (Array.isArray(levelsStats)) {
    const normLevels = [];
    let prev = null;
    for (let i = 0; i < levelsStats.length; i++) {
      const lv = normalizeEnemyLevelEntry(levelsStats[i], i, prev);
      if (lv) { normLevels.push(lv); prev = lv; }
    }
    levelsStats = normLevels;
  } else {
    const baseAttrs = unwrapAttributesMap(raw.attributes || raw.baseAttributes || {});
    const rangeRadius = Number(raw.rangeRadius != null ? raw.rangeRadius : (raw.combatMeta && raw.combatMeta.rangeRadius) || 0) || 0;
    const applyWay = String(raw.applyWay || (raw.combatMeta && raw.combatMeta.applyWay) || (rangeRadius > 0 ? 'RANGED' : 'MELEE'));
    levelsStats = [{
      level: 0,
      applyWay,
      motion: String((raw.combatMeta && raw.combatMeta.motion) || 'WALK'),
      lifePointReduce: Number((raw.combatMeta && raw.combatMeta.lifePointReduce) || 1),
      rangeRadius,
      notCountInTotal: false,
      attributes: baseAttrs,
    }];
  }

  const lv0 = levelsStats[0] || { attributes: {}, rangeRadius: 0, applyWay: 'MELEE' };
  const attrs = Object.assign({}, lv0.attributes || {}, unwrapAttributesMap(raw.attributes || {}));
  const rawImm = safeJsonParse(raw.immunities || raw.immunities_json, {});
  const immunities = normalizeEnemyImmunities(rawImm, attrs);
  const enemyLevel = String(raw.enemyLevel || raw.enemy_level || raw.level || 'NORMAL').toUpperCase();
  const nameZh = String(raw.nameZh || raw.name_zh || raw.name || lv0.name || enemyId);
  const combatMeta = Object.assign(
    {
      applyWay: lv0.applyWay || 'MELEE',
      motion: lv0.motion || 'WALK',
      lifePointReduce: lv0.lifePointReduce || 1,
      rangeRadius: lv0.rangeRadius || 0,
    },
    safeJsonParse(raw.combatMeta || raw.combat_meta_json, {}) || {}
  );
  const races = safeJsonParse(raw.races || raw.race_json, []);

  return {
    enemyId,
    nameZh,
    name: nameZh,
    enemyLevel,
    level: enemyLevel,
    races: Array.isArray(races) ? races : [],
    massLevel: raw.massLevel != null ? Number(raw.massLevel) : (raw.mass_level != null ? Number(raw.mass_level) : Number(attrs.massLevel || 0)),
    tauntLevel: raw.tauntLevel != null ? Number(raw.tauntLevel) : (raw.taunt_level != null ? Number(raw.taunt_level) : Number(attrs.tauntLevel || 0)),
    immunities,
    levelsStats,
    attributes: attrs,
    combatMeta,
    source: raw.source || sourceTag,
  };
}

function isEnemyDatabaseSlice(obj) {
  if (!obj) return false;
  if (isPlainObject(obj) && Array.isArray(obj.enemies) && obj.enemies.length > 0) {
    const first = obj.enemies[0];
    return isPlainObject(first) && Boolean((first.Key && Array.isArray(first.Value)) || first.enemyId || first.enemy_id);
  }
  if (Array.isArray(obj) && obj.length > 0) {
    const first = obj[0];
    return isPlainObject(first) && Boolean((first.Key && Array.isArray(first.Value)) || first.enemyId || first.enemy_id);
  }
  if (isPlainObject(obj) && (obj.enemyId || obj.enemy_id) && !obj.mapData && !obj.operators && !obj.actions) {
    return true;
  }
  // Map of enemy_id -> enemy object
  if (isPlainObject(obj) && !obj.format && !obj.mapData && !obj.operators && !obj.actions && !obj.seasonInfoDataMap) {
    const keys = Object.keys(obj);
    if (keys.length > 0 && keys.every((k) => /^enemy_/i.test(k) && isPlainObject(obj[k]))) {
      return true;
    }
  }
  return false;
}

function parseEnemyDatabaseSlice(raw, sourceTag = 'hotfix') {
  const enemies = [];
  const warnings = [];
  let src = raw;
  if (typeof src === 'string') src = JSON.parse(src.replace(/^\uFEFF/, ''));

  if (isPlainObject(src) && Array.isArray(src.enemies)) {
    for (const item of src.enemies) {
      const rec = normalizeEnemyRecord(item, null, sourceTag);
      if (rec) enemies.push(rec);
      else warnings.push({ code: 'ENEMY_SKIPPED', message: '跳过无法解析的敌人条目' });
    }
  } else if (Array.isArray(src)) {
    for (const item of src) {
      const rec = normalizeEnemyRecord(item, null, sourceTag);
      if (rec) enemies.push(rec);
    }
  } else if (isPlainObject(src) && (src.enemyId || src.enemy_id || src.Key)) {
    const rec = normalizeEnemyRecord(src, null, sourceTag);
    if (rec) enemies.push(rec);
  } else if (isPlainObject(src)) {
    for (const [k, v] of Object.entries(src)) {
      const rec = normalizeEnemyRecord(v, k, sourceTag);
      if (rec) enemies.push(rec);
    }
  }
  return { enemies, warnings };
}

function resolveEnemyWithOverlay(enemyId, clientDb, customEnemiesMap) {
  if (!enemyId) return null;
  if (customEnemiesMap && customEnemiesMap[enemyId]) {
    return normalizeEnemyRecord(customEnemiesMap[enemyId], enemyId, 'hotfix');
  }
  if (clientDb && typeof clientDb.getEnemy === 'function') {
    return clientDb.getEnemy(enemyId);
  }
  return null;
}

function buildEffectiveStageEnemyEntry(enemyId, levelIndex, overwrittenData, resolvedEnemy, existingEntry) {
  const ovRaw = isPlainObject(overwrittenData) ? overwrittenData : {};
  const ovAttrs = unwrapAttributesMap(ovRaw.attributes || (!ovRaw.attributes && !ovRaw.rangeRadius ? ovRaw : {}));
  const ovImmRaw = isPlainObject(ovRaw.immunities) ? ovRaw.immunities : {};
  const ovRange = unwrapMValue(ovRaw.rangeRadius, undefined);

  const src = resolvedEnemy || existingEntry || {};
  const levelsStats = Array.isArray(src.levelsStats) && src.levelsStats.length
    ? src.levelsStats
    : (Array.isArray(existingEntry && existingEntry.levelsStats) ? existingEntry.levelsStats : []);
  const lvIdx = Math.max(0, Math.min(Math.max(0, levelsStats.length - 1), Number(levelIndex || 0)));
  const lv = levelsStats[lvIdx] || levelsStats[0] || {};
  const baseAttrs = Object.assign({}, lv.attributes || src.baseAttributes || src.attributes || {});
  const effectiveAttrs = Object.assign({}, baseAttrs, ovAttrs);
  const immunities = normalizeEnemyImmunities(Object.assign({}, src.immunities || {}, ovImmRaw), effectiveAttrs);
  const combatMeta = Object.assign({}, src.combatMeta || {});
  if (ovRange !== undefined && Number.isFinite(Number(ovRange))) {
    combatMeta.rangeRadius = Number(ovRange);
  }

  return Object.assign({}, existingEntry || {}, {
    enemyId,
    nameZh: (resolvedEnemy && resolvedEnemy.nameZh) || (existingEntry && existingEntry.nameZh) || enemyId,
    name: (resolvedEnemy && resolvedEnemy.nameZh) || (existingEntry && existingEntry.name) || enemyId,
    enemyLevel: (resolvedEnemy && resolvedEnemy.enemyLevel) || (existingEntry && existingEntry.enemyLevel) || 'NORMAL',
    level: (resolvedEnemy && resolvedEnemy.enemyLevel) || (existingEntry && existingEntry.level) || 'NORMAL',
    levelIndex: Number(levelIndex || 0),
    massLevel: resolvedEnemy ? resolvedEnemy.massLevel : ((existingEntry && existingEntry.massLevel) || 0),
    tauntLevel: resolvedEnemy ? resolvedEnemy.tauntLevel : ((existingEntry && existingEntry.tauntLevel) || 0),
    races: (resolvedEnemy && resolvedEnemy.races) || (existingEntry && existingEntry.races) || [],
    baseAttributes: baseAttrs,
    attributes: effectiveAttrs,
    overwrittenAttrs: Object.keys(ovAttrs).length ? ovAttrs : (existingEntry ? existingEntry.overwrittenAttrs || null : null),
    overwrittenData: isPlainObject(overwrittenData) ? overwrittenData : (existingEntry ? existingEntry.overwrittenData || null : null),
    immunities,
    levelsStats,
    combatMeta,
    source: (resolvedEnemy && resolvedEnemy.source) || (existingEntry && existingEntry.source) || 'db',
  });
}

function enrichStageBundleWithOverlayEnemies(stageBundle, clientDb, customEnemiesMap) {
  if (!stageBundle || typeof stageBundle !== 'object') return stageBundle;
  const hasOverlay = customEnemiesMap && Object.keys(customEnemiesMap).length > 0;
  const overrides = Array.isArray(stageBundle.overrides) ? stageBundle.overrides : [];
  const existingEnemies = Array.isArray(stageBundle.enemies) ? stageBundle.enemies : [];
  const existingById = new Map(existingEnemies.map((e) => [e.enemyId || e.enemy_id || e.id, e]));

  // Fast path: DB stage already populated and none of its enemies are overridden by customEnemiesMap
  if (!hasOverlay && existingEnemies.length > 0) {
    const missingAny = overrides.some((o) => o && o.enemyId && !existingById.has(o.enemyId));
    if (!missingAny) return stageBundle;
  }

  const outEnemies = [];
  const seen = new Set();

  for (const e of existingEnemies) {
    const eid = e.enemyId || e.enemy_id || e.id;
    if (!eid || seen.has(eid)) continue;
    seen.add(eid);
    const customHit = customEnemiesMap && customEnemiesMap[eid] ? normalizeEnemyRecord(customEnemiesMap[eid], eid, 'hotfix') : null;
    if (customHit) {
      const ov = overrides.find((o) => o && o.enemyId === eid);
      outEnemies.push(buildEffectiveStageEnemyEntry(eid, e.levelIndex || (ov && ov.levelIndex) || 0, (ov && (ov.overwrittenData || ov.overwrittenAttrs)) || e.overwrittenData || e.overwrittenAttrs, customHit, e));
    } else if (!e.levelsStats || !e.levelsStats.length || e.nameZh === eid) {
      const resolved = resolveEnemyWithOverlay(eid, clientDb, customEnemiesMap);
      if (resolved) {
        const ov = overrides.find((o) => o && o.enemyId === eid);
        outEnemies.push(buildEffectiveStageEnemyEntry(eid, e.levelIndex || (ov && ov.levelIndex) || 0, (ov && (ov.overwrittenData || ov.overwrittenAttrs)) || e.overwrittenData || e.overwrittenAttrs, resolved, e));
      } else {
        outEnemies.push(e);
      }
    } else {
      outEnemies.push(e);
    }
  }

  for (const ov of overrides) {
    if (!ov || !ov.enemyId || seen.has(ov.enemyId)) continue;
    seen.add(ov.enemyId);
    const resolved = resolveEnemyWithOverlay(ov.enemyId, clientDb, customEnemiesMap);
    outEnemies.push(buildEffectiveStageEnemyEntry(ov.enemyId, ov.levelIndex || 0, ov.overwrittenData || ov.overwrittenAttrs || null, resolved, null));
  }

  return Object.assign({}, stageBundle, { enemies: outEnemies });
}

// ---------------------------------------------------------------------------
// 3. Unified Search & Alias Overlay
// ---------------------------------------------------------------------------

function scoreMatch(qLower, candidateText) {
  if (!candidateText) return null;
  const s = String(candidateText).toLowerCase();
  if (s === qLower) return 10;
  if (s.startsWith(qLower)) return 25;
  if (s.includes(qLower)) return 45;
  return null;
}

function searchEntitiesWithOverlay(query, opts, ctx) {
  const q = String(query == null ? '' : query).trim();
  const limit = Math.max(1, Math.min(100, Number(opts && opts.limit) || 25));
  if (!q) return { results: [] };
  const qLower = q.toLowerCase();

  const dbRes = ctx && ctx.clientDb && typeof ctx.clientDb.searchEntities === 'function'
    ? ctx.clientDb.searchEntities(q, opts)
    : { results: [] };

  const seen = new Map();
  const addHit = (score, hit) => {
    const key = `${hit.entityType}:${hit.entityId}`;
    const prev = seen.get(key);
    if (!prev || score < prev.score) seen.set(key, { score, hit });
  };

  // Seed DB results with base ranks preserving original DB order
  (dbRes.results || []).forEach((hit, idx) => {
    addHit(60 + idx * 0.25, hit);
  });

  // Search hot-updated custom operators + preset-only operators
  const opCandidates = new Map();
  for (const raw of Object.values((ctx && ctx.customOpsMap) || {})) {
    const norm = normalizeCustomOperatorRecord(raw, 'hotfix');
    if (norm) opCandidates.set(norm.charId, norm);
  }
  const presetsArr = Array.isArray(ctx && ctx.presetCards) ? ctx.presetCards : Object.values((ctx && ctx.presetCards) || {});
  for (const card of presetsArr) {
    if (!isPlainObject(card)) continue;
    const cid = card.charId || card.presetId;
    if (!cid || opCandidates.has(cid)) continue;
    const norm = normalizeCustomOperatorRecord(card, 'preset');
    if (norm) opCandidates.set(norm.charId, norm);
  }

  for (const op of opCandidates.values()) {
    let best = null;
    let matchedAlias = null;
    const check = (txt, bonus = 0) => {
      const sc = scoreMatch(qLower, txt);
      if (sc != null && (best == null || sc + bonus < best)) {
        best = sc + bonus;
        matchedAlias = txt;
      }
    };
    check(op.nameZh, 0);
    check(op.nameEn, 1);
    check(op.appellation, 1.5);
    check(op.charId, 2);
    for (const a of (op.aliases || [])) check(a.alias, 0.5);
    for (const t of (op.tags || [])) check(t, 6);
    if (best != null) {
      addHit(best, {
        entityType: 'operator',
        entityId: op.charId,
        nameZh: op.nameZh,
        subtitle: `${op.rarity}★ ${PROFESSION_ZH[op.profession] || op.profession} · ${op.subProfessionId || '热更'}`,
        matchedAlias,
        source: op.source || 'hotfix',
      });
    }
  }

  // Search hot-updated custom enemies
  for (const raw of Object.values((ctx && ctx.customEnemiesMap) || {})) {
    const e = normalizeEnemyRecord(raw, null, 'hotfix');
    if (!e) continue;
    let best = null;
    let matchedAlias = null;
    for (const cand of [e.nameZh, e.enemyId]) {
      const sc = scoreMatch(qLower, cand);
      if (sc != null && (best == null || sc < best)) { best = sc; matchedAlias = cand; }
    }
    if (best != null) {
      addHit(best + 2, {
        entityType: 'enemy',
        entityId: e.enemyId,
        nameZh: e.nameZh,
        subtitle: `[${e.enemyLevel}] ${e.enemyId}`,
        matchedAlias,
        source: 'hotfix',
      });
    }
  }

  // Search custom stages
  for (const bundle of Object.values((ctx && ctx.customStagesMap) || {})) {
    const st = bundle && bundle.stage;
    if (!st || !st.stageId) continue;
    let best = null;
    let matchedAlias = null;
    for (const cand of [st.nameZh, st.name, st.code, st.stageId]) {
      const sc = scoreMatch(qLower, cand);
      if (sc != null && (best == null || sc < best)) { best = sc; matchedAlias = cand; }
    }
    if (best != null) {
      addHit(best + 1, {
        entityType: 'stage',
        entityId: st.stageId,
        nameZh: st.nameZh || st.code || st.stageId,
        subtitle: `${st.code || st.stageId} · ${st.isCrisis ? '危机合约' : '热更关卡'}`,
        matchedAlias,
        source: st.source || 'hotfix',
      });
    }
  }

  const results = [...seen.values()]
    .sort((a, b) => a.score - b.score || String(a.hit.entityId).localeCompare(String(b.hit.entityId)))
    .slice(0, limit)
    .map((x) => x.hit);
  return { results };
}

function resolveAliasWithOverlay(nameOrAlias, clientDb, customOpsMap, presetCards) {
  if (!nameOrAlias) return null;
  const s = String(nameOrAlias).trim();
  if (!s) return null;
  const lower = s.toLowerCase();

  for (const raw of Object.values(customOpsMap || {})) {
    const op = normalizeCustomOperatorRecord(raw, 'hotfix');
    if (!op) continue;
    if (op.charId === s || op.nameZh.toLowerCase() === lower || (op.nameEn && op.nameEn.toLowerCase() === lower)) {
      return op.charId;
    }
    if ((op.aliases || []).some((a) => String(a.alias || '').toLowerCase() === lower)) {
      return op.charId;
    }
  }
  const presetsArr = Array.isArray(presetCards) ? presetCards : Object.values(presetCards || {});
  for (const card of presetsArr) {
    if (!isPlainObject(card)) continue;
    const cid = card.charId || card.presetId;
    if (!cid) continue;
    if (cid === s || (card.nameZh && String(card.nameZh).toLowerCase() === lower)) return cid;
  }
  if (clientDb && typeof clientDb.resolveAliasToCharId === 'function') {
    return clientDb.resolveAliasToCharId(s);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 4. Offline Icon Priority Resolution & Safe Unpack (`userdata/assets/`)
// ---------------------------------------------------------------------------

function resolveOverlayAssetDirs(userdataDir) {
  const base = path.join(path.resolve(toNativePath(userdataDir)), 'assets');
  return {
    avatars: path.join(base, 'avatars'),
    skills: path.join(base, 'skills'),
    enemies: path.join(base, 'enemies'),
  };
}

function unpackAkpackAssets(assetsObj, userdataDir) {
  const result = { written: { avatars: 0, skills: 0, enemies: 0 }, totalFiles: 0, totalBytes: 0, errors: [] };
  if (!isPlainObject(assetsObj)) return result;
  const dirs = resolveOverlayAssetDirs(userdataDir);

  // First pass: validate ALL entries & total byte cap before writing anything
  const staged = [];
  let totalBytes = 0;
  for (const kind of Object.keys(assetsObj)) {
    if (!ASSET_KINDS.includes(kind)) {
      result.errors.push({ code: 'INVALID_ASSET_KIND', path: `assets.${kind}`, message: `不支持的图标分类 "${kind}"` });
      continue;
    }
    const bucket = assetsObj[kind];
    if (!isPlainObject(bucket)) {
      result.errors.push({ code: 'INVALID_FIELD', path: `assets.${kind}`, message: `assets.${kind} 必须是对象` });
      continue;
    }
    const rootDir = path.resolve(dirs[kind]);
    for (const [k, b64] of Object.entries(bucket)) {
      const check = validateAssetEntry(kind, k, b64);
      if (!check.ok) {
        result.errors.push({ code: check.code, path: `assets.${kind}.${k}`, message: check.message });
        continue;
      }
      const target = path.resolve(rootDir, check.fileName);
      if (!target.startsWith(rootDir + path.sep)) {
        result.errors.push({ code: 'PATH_TRAVERSAL', path: `assets.${kind}.${k}`, message: '图标路径越界' });
        continue;
      }
      totalBytes += check.buffer.length;
      staged.push({ kind, target, buffer: check.buffer });
    }
  }

  if (totalBytes > MAX_ASSET_TOTAL_BYTES) {
    result.errors.push({ code: 'ASSETS_TOTAL_TOO_LARGE', path: 'assets', message: `图标总大小 ${totalBytes}B 超出上限 ${MAX_ASSET_TOTAL_BYTES}B` });
    return result;
  }

  for (const item of staged) {
    writeFileAtomic(item.target, item.buffer, { backup: false });
    result.written[item.kind] += 1;
    result.totalFiles += 1;
    result.totalBytes += item.buffer.length;
  }
  return result;
}

function resolveAssetFileWithOverlay(kind, fileName, bundledDir, overlayDir) {
  if (!fileName || !fileName.toLowerCase().endsWith('.webp')) return null;
  for (const dir of [overlayDir, bundledDir]) {
    if (!dir) continue;
    const rootResolved = path.resolve(dir);
    const filePath = path.resolve(rootResolved, fileName);
    if (!filePath.startsWith(rootResolved + path.sep)) continue;
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        return { filePath, source: dir === overlayDir ? 'overlay' : 'bundled' };
      }
    } catch (_) { /* try next */ }
  }
  return null;
}

function countUniqueWebpFiles(primaryDir, fallbackDir) {
  const names = new Set();
  for (const dir of [primaryDir, fallbackDir]) {
    if (!dir) continue;
    try {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (f.toLowerCase().endsWith('.webp')) names.add(f.toLowerCase());
      }
    } catch (_) { /* ignore */ }
  }
  return names.size;
}

// ---------------------------------------------------------------------------
// 5. Base Client SQLite DB Validation & Safe Hot-Replace Gate
// ---------------------------------------------------------------------------

function isSqliteBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= SQLITE_HEADER.length
    && buf.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER);
}

function validateClientDbFile(filePath) {
  const nativePath = path.resolve(toNativePath(filePath));
  if (!fs.existsSync(nativePath) || !fs.statSync(nativePath).isFile()) {
    return { ok: false, code: 'ENOENT', error: `底座库文件不存在：${nativePath}` };
  }
  const raw = fs.readFileSync(nativePath);
  if (!isSqliteBuffer(raw)) {
    return { ok: false, code: 'INVALID_SQLITE', error: '不是有效的 SQLite 3 数据库文件' };
  }

  // Byte-level privacy gate (must contain zero bilibili URLs / BV ids)
  const latin1 = raw.toString('latin1');
  for (const p of CLIENT_DB_PRIVACY_PATTERNS) {
    if (p.re.test(latin1)) {
      return { ok: false, code: 'PRIVACY_VIOLATION', error: `底座库隐私门禁拦截：检测到敏感特征 "${p.label}"` };
    }
  }

  let db;
  try {
    db = new DatabaseSync(nativePath, { readOnly: true });
    const qck = db.prepare('PRAGMA quick_check').get();
    if (!qck || qck.quick_check !== 'ok') {
      return { ok: false, code: 'CORRUPT_SQLITE', error: 'SQLite 完整性校验失败' };
    }
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => r.name)
    );
    const missing = REQUIRED_CLIENT_DB_TABLES.filter((t) => !tables.has(t));
    if (missing.length) {
      return { ok: false, code: 'MISSING_TABLES', error: `底座库缺少核心表：${missing.join(', ')}` };
    }
    const opCount = Number(db.prepare('SELECT COUNT(*) AS c FROM operators').get().c || 0);
    const enCount = Number(db.prepare('SELECT COUNT(*) AS c FROM enemies').get().c || 0);
    const stCount = Number(db.prepare('SELECT COUNT(*) AS c FROM stages').get().c || 0);
    if (opCount <= 0) {
      return { ok: false, code: 'EMPTY_DB', error: '底座库 operators 表为空' };
    }
    const metaRows = db.prepare('SELECT key, value FROM client_meta').all();
    const meta = {};
    for (const r of metaRows) meta[r.key] = r.value;
    return {
      ok: true,
      dbVersion: meta.data_version || 'unknown',
      schemaVersion: meta.schema_version || 'unknown',
      counts: { operators: opCount, enemies: enCount, stages: stCount },
      sizeBytes: raw.length,
    };
  } catch (err) {
    return { ok: false, code: 'INVALID_SQLITE', error: `无法打开 SQLite 底座库：${err.message}` };
  } finally {
    if (db) { try { db.close(); } catch (_) { /* ignore */ } }
  }
}

function normalizeOperatorPrimitiveOverride(raw, fallbackCharId = null) {
  if (!isPlainObject(raw)) return null;
  const norm = sim.primitiveCatalog.normalizePrimitiveEffect(raw);
  if (!norm) return null;
  const charId = String(raw.charId || raw.char_id || fallbackCharId || '').trim();
  if (!charId) return null;
  return Object.assign({}, norm, {
    charId,
    scope: String(raw.scope || 'skill'),
    scopeId: String(raw.scopeId || raw.scope_id || (raw.skillIndex ? `skill_${raw.skillIndex}` : 'custom')),
    skillIndex: Number.isFinite(Number(raw.skillIndex != null ? raw.skillIndex : raw.skill_index))
      ? Number(raw.skillIndex != null ? raw.skillIndex : raw.skill_index)
      : 0,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
  });
}

/**
 * Merge DB-compiled primitives with `userdata/custom_primitives.json` overlay for one operator.
 * Overlay entries replace DB entries sharing the same `(scope, scopeId)` when `replaceScope`
 * is set, or append/dedupe cleanly so user-verified overrides take priority.
 */
function mergeOperatorPrimitives(dbPrimitives, overlayEntry) {
  const base = Array.isArray(dbPrimitives) ? dbPrimitives.slice() : [];
  if (!overlayEntry) return base;
  const list = Array.isArray(overlayEntry)
    ? overlayEntry
    : (Array.isArray(overlayEntry.primitives) ? overlayEntry.primitives : []);
  if (!list.length) return base;

  const replaceScopes = new Set();
  const normalized = [];
  for (const raw of list) {
    const item = normalizeOperatorPrimitiveOverride(raw);
    if (!item) continue;
    if (raw.replaceScope || item.source === 'verified') {
      replaceScopes.add(`${item.scope}|${item.scopeId}`);
    }
    normalized.push(item);
  }
  const kept = base.filter((b) => !replaceScopes.has(`${b.scope}|${b.scopeId}`));
  return kept.concat(normalized);
}

function normalizeEnemyMechanicTagRecord(raw, fallbackEnemyId = null) {
  if (!isPlainObject(raw)) return null;
  const enemyId = String(raw.enemyId || raw.enemy_id || fallbackEnemyId || '').trim();
  if (!enemyId) return null;
  return {
    enemyId,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    summaryZh: String(raw.summaryZh || raw.summary_zh || ''),
    immunitiesZh: Array.isArray(raw.immunitiesZh) ? raw.immunitiesZh.map(String) : [],
    threatFlags: isPlainObject(raw.threatFlags) ? Object.assign({}, raw.threatFlags) : {},
  };
}

module.exports = {
  SQLITE_HEADER,
  REQUIRED_CLIENT_DB_TABLES,
  normalizeCustomOperatorRecord,
  normalizeOperatorPrimitiveOverride,
  mergeOperatorPrimitives,
  normalizeEnemyMechanicTagRecord,
  buildOperatorSummary,
  mergeOperatorsList,
  resolveOperatorBundleWithOverlay,
  resolveOperatorStatsWithOverlay,
  normalizeEnemyRecord,
  isEnemyDatabaseSlice,
  parseEnemyDatabaseSlice,
  resolveEnemyWithOverlay,
  enrichStageBundleWithOverlayEnemies,
  searchEntitiesWithOverlay,
  resolveAliasWithOverlay,
  resolveOverlayAssetDirs,
  unpackAkpackAssets,
  resolveAssetFileWithOverlay,
  countUniqueWebpFiles,
  isSqliteBuffer,
  validateClientDbFile,
};
