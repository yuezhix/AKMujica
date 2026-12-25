'use strict';
/**
 * Read-only node:sqlite repository for Mujica CC Studio (akmujica_client.db).
 *
 * Uses Node/Electron 35 built-in `node:sqlite` (`DatabaseSync` with `{ readOnly: true }`).
 * Strictly uses native OS filesystem paths (never unencoded `file://` URLs).
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const sim = require('../sim');
const { resolveOperatorStats, filterContractModules, blackboardToObject } = sim.statSolver;
const presets = sim.presets;
const { toNativePath } = require('../io/userdata_store');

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

const DEFAULT_DEMO_STAGE_ID = 'level_recalrune_02-04';

function safeJsonParse(text, fallback) {
  if (text == null || text === '') return fallback;
  if (typeof text !== 'string') return text;
  try { return JSON.parse(text); } catch (_) { return fallback; }
}

function stripRichTags(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

function plainRow(row) {
  return row ? Object.assign({}, row) : null;
}

/**
 * Resolve `akmujica_client.db` via native OS paths only:
 *   1. explicit `options.dbPath`
 *   2. hot-replaced `path.join(options.userdataDir, 'akmujica_client.db')` (if valid SQLite header)
 *   3. packaged `path.join(process.resourcesPath, 'akmujica_client.db')`
 *   4. dev `path.join(__dirname, '..', '..', 'resources', 'akmujica_client.db')`
 */
function hasSqliteHeader(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      const n = fs.readSync(fd, buf, 0, 16, 0);
      return n === 16 && buf.toString('ascii') === 'SQLite format 3\0';
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return false;
  }
}

function resolveDbPath(options = {}) {
  if (options && options.dbPath) {
    return path.resolve(toNativePath(options.dbPath));
  }
  const candidates = [];
  if (options && options.userdataDir) {
    const udDb = path.join(path.resolve(toNativePath(options.userdataDir)), 'akmujica_client.db');
    if (hasSqliteHeader(udDb)) {
      return path.resolve(udDb);
    }
  }
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'akmujica_client.db'));
  }
  candidates.push(path.join(__dirname, '..', '..', 'resources', 'akmujica_client.db'));
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return path.resolve(c);
    } catch (_) { /* try next */ }
  }
  return path.resolve(candidates[candidates.length - 1]);
}

function normalizeMapData(rawMapData) {
  if (!rawMapData || typeof rawMapData !== 'object') {
    return { width: 0, height: 0, grid: [], palette: [], map: [], tiles: [], predefines: null };
  }
  // DB compact format uses { width, height, grid, palette, predefines }
  // Importer raw format uses { width, height, map, tiles }
  const grid = Array.isArray(rawMapData.grid)
    ? rawMapData.grid
    : (Array.isArray(rawMapData.map) ? rawMapData.map : []);
  const palette = Array.isArray(rawMapData.palette)
    ? rawMapData.palette
    : (Array.isArray(rawMapData.tiles) ? rawMapData.tiles : []);
  const height = Number.isFinite(Number(rawMapData.height)) ? Number(rawMapData.height) : grid.length;
  const width = Number.isFinite(Number(rawMapData.width))
    ? Number(rawMapData.width)
    : grid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
  const tiles = palette.map((t, index) => Object.assign({ index }, t));
  return {
    width,
    height,
    grid,
    palette,
    map: grid,
    tiles,
    predefines: rawMapData.predefines || null,
  };
}

function normalizeCrisisRuneRow(row) {
  const packed = safeJsonParse(row.packed_rune_json, {}) || {};
  const inner = packed.packedRune && typeof packed.packedRune === 'object' ? packed.packedRune : null;
  const subRunes = inner && Array.isArray(inner.runes)
    ? inner.runes
    : (Array.isArray(packed.runes) ? packed.runes : (packed.key ? [packed] : []));
  const firstSub = subRunes[0] || {};
  const rawDesc = (inner && inner.description) || packed.description || '';
  const score = Number.isFinite(Number(row.score))
    ? Number(row.score)
    : Number((inner && inner.points) || packed.score || 0);
  const mutexGroupKey = row.mutex_group_key
    || packed.exclusiveGroupId
    || (inner && inner.mutexGroupKey)
    || null;
  const blackboard = Array.isArray(firstSub.blackboard)
    ? firstSub.blackboard
    : (Array.isArray(packed.blackboard) ? packed.blackboard : []);

  const out = {
    runeId: row.rune_id,
    shortId: packed.runeId || (inner && inner.id) || String(row.rune_id).split(':').pop(),
    seasonId: row.season_id || null,
    stageId: row.stage_id || null,
    key: row.rune_key || firstSub.key || packed.key || '',
    runeKey: row.rune_key || firstSub.key || packed.key || '',
    score,
    mutexGroupKey,
    essential: !!packed.essential,
    sortId: Number.isFinite(Number(packed.sortId)) ? Number(packed.sortId) : 0,
    description: rawDesc,
    descriptionPlain: stripRichTags(rawDesc),
    blackboard,
    selector: firstSub.selector || packed.selector || null,
    runes: subRunes,
  };
  if (inner) {
    out.packedRune = inner;
  }
  return out;
}

function normalizeImmunities(rawImm, baseAttrs) {
  const out = {};
  const src = Object.assign({}, rawImm || {});
  const a = baseAttrs || {};
  const mapPairs = [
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
  for (const [shortKey, longKey] of mapPairs) {
    const val = Boolean(src[shortKey] || src[longKey] || a[longKey] || a[shortKey]);
    out[shortKey] = val;
    out[longKey] = val;
  }
  return out;
}

function escapeFtsPhrase(q) {
  return `"${String(q || '').replace(/"/g, '""')}"`;
}

/**
 * Open a read-only `akmujica_client.db` repository.
 * @param {object} [options] { dbPath?: string }
 */
function openClientDb(options = {}) {
  const dbPath = resolveDbPath(options);
  const db = new DatabaseSync(dbPath, { readOnly: true });

  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
  );
  const hasPrimitivesTable = existingTables.has('operator_primitives');
  const hasEnemyTagsTable = existingTables.has('enemy_mechanic_tags');

  // Prepared statements for fast repeated lookups
  const stmts = {
    getOperatorPrimitives: hasPrimitivesTable
      ? db.prepare(`
        SELECT prim_id, char_id, scope, scope_id, skill_index,
               primitive, primitive_zh, label_zh, summary_zh, on_trigger,
               params_json, bb_keys_json, source, rng_risk_json, tags_json
        FROM operator_primitives
        WHERE char_id = ?
        ORDER BY CASE scope WHEN 'skill' THEN 0 WHEN 'talent' THEN 1 ELSE 2 END, skill_index ASC, prim_id ASC
      `)
      : null,
    allOperatorPrimitives: hasPrimitivesTable
      ? db.prepare(`
        SELECT prim_id, char_id, scope, scope_id, skill_index,
               primitive, primitive_zh, label_zh, summary_zh, on_trigger,
               params_json, bb_keys_json, source, rng_risk_json, tags_json
        FROM operator_primitives
        ORDER BY char_id ASC, skill_index ASC, prim_id ASC
      `)
      : null,
    getEnemyMechanicTags: hasEnemyTagsTable
      ? db.prepare('SELECT enemy_id, tags_json, summary_zh, immunities_zh_json, threat_flags_json FROM enemy_mechanic_tags WHERE enemy_id = ?')
      : null,
    allEnemyMechanicTags: hasEnemyTagsTable
      ? db.prepare('SELECT enemy_id, tags_json, summary_zh, immunities_zh_json, threat_flags_json FROM enemy_mechanic_tags')
      : null,
    clientMeta: db.prepare('SELECT key, value FROM client_meta'),
    listOperators: db.prepare(`
      SELECT char_id, base_char_id, name_zh, name_en, appellation,
             profession, sub_profession_id, rarity, position,
             is_not_obtainable, tag_list_json
      FROM operators
      ORDER BY rarity DESC, char_id ASC
    `),
    getOperator: db.prepare('SELECT * FROM operators WHERE char_id = ?'),
    getOperatorPhases: db.prepare('SELECT * FROM operator_phases WHERE char_id = ? ORDER BY phase_index ASC'),
    getOperatorSkills: db.prepare('SELECT * FROM operator_skills WHERE char_id = ? ORDER BY skill_index ASC'),
    getOperatorTalents: db.prepare('SELECT * FROM operator_talents WHERE char_id = ? ORDER BY talent_index ASC'),
    getOperatorModules: db.prepare('SELECT * FROM operator_modules WHERE char_id = ? ORDER BY equip_id ASC'),
    getOperatorSummons: db.prepare('SELECT * FROM summons WHERE owner_char_id = ? ORDER BY summon_id ASC'),
    getEntityMechanics: db.prepare(`
      SELECT mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind,
             tags_json, structured_params_json, summary_zh, raw_excerpt,
             source_layer, source_url, source_revid, discovered_version,
             confidence, verification_status, patch_status, updated_at
      FROM entity_mechanics
      WHERE entity_id = ?
      ORDER BY CASE WHEN source_layer = 'L3_prts' THEN 0 ELSE 1 END, sub_id ASC, mech_id ASC
    `),
    getEntityAliases: db.prepare(`
      SELECT alias, alias_type FROM entity_aliases
      WHERE entity_id = ?
      ORDER BY CASE alias_type WHEN 'official_zh' THEN 0 WHEN 'slang' THEN 1 WHEN 'official_en' THEN 2 ELSE 3 END, alias ASC
    `),
    aliasExact: db.prepare(`
      SELECT entity_type, entity_id, alias, alias_type
      FROM entity_aliases
      WHERE lower(alias) = lower(?)
      LIMIT ?
    `),
    aliasPrefix: db.prepare(`
      SELECT entity_type, entity_id, alias, alias_type
      FROM entity_aliases
      WHERE lower(alias) LIKE lower(?)
      LIMIT ?
    `),
    aliasContains: db.prepare(`
      SELECT entity_type, entity_id, alias, alias_type
      FROM entity_aliases
      WHERE lower(alias) LIKE lower(?)
      LIMIT ?
    `),
    ftsPhrase: db.prepare(`
      SELECT entity_type, entity_id, sub_id, title, aliases, body, tags,
             bm25(fts_search_index) AS rank
      FROM fts_search_index
      WHERE fts_search_index MATCH ?
      ORDER BY CASE WHEN sub_id = 'general' THEN 0 ELSE 1 END, rank ASC
      LIMIT ?
    `),
    opLike: db.prepare(`
      SELECT char_id, name_zh, name_en, profession, sub_profession_id, rarity
      FROM operators
      WHERE lower(name_zh) LIKE lower(?) OR lower(COALESCE(name_en, '')) LIKE lower(?) OR lower(char_id) LIKE lower(?)
      ORDER BY rarity DESC
      LIMIT ?
    `),
    enemyById: db.prepare('SELECT * FROM enemies WHERE enemy_id = ?'),
    listStages: db.prepare(`
      SELECT s.stage_id, s.code, s.name_zh, s.zone_id, s.stage_type, s.danger_level,
             s.level_id, s.is_crisis, s.move_multiplier, s.waves_summary_json,
             (s.map_data_json IS NOT NULL AND length(s.map_data_json) > 2) AS has_map,
             (SELECT COUNT(*) FROM stage_enemy_overrides o WHERE o.stage_id = s.stage_id) AS override_count,
             (SELECT COUNT(*) FROM crisis_v2_runes r WHERE r.stage_id = s.stage_id) AS rune_count
      FROM stages s
      ORDER BY s.is_crisis DESC,
               CASE WHEN s.stage_id LIKE 'level_recalrune_%' THEN 0 WHEN s.stage_id LIKE 'level_crisis_v2_%' THEN 1 ELSE 2 END,
               s.stage_id ASC
    `),
    getStage: db.prepare('SELECT * FROM stages WHERE stage_id = ?'),
    getStageOverrides: db.prepare(`
      SELECT o.*, e.name_zh, e.enemy_level, e.race_json, e.mass_level, e.taunt_level,
             e.immunities_json, e.levels_stats_json, e.combat_meta_json
      FROM stage_enemy_overrides o
      JOIN enemies e ON e.enemy_id = o.enemy_id
      WHERE o.stage_id = ?
      ORDER BY CASE e.enemy_level WHEN 'BOSS' THEN 0 WHEN 'ELITE' THEN 1 ELSE 2 END, o.enemy_id ASC
    `),
    getStageCrisisRunes: db.prepare(`
      SELECT rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_rune_json
      FROM crisis_v2_runes
      WHERE stage_id = ?
      ORDER BY score ASC, rune_id ASC
    `),
    listCrisisSeasons: db.prepare('SELECT season_id, name_zh, stage_id, raw_json FROM crisis_v2_seasons ORDER BY season_id ASC'),
    allCrisisRunes: db.prepare('SELECT rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_rune_json FROM crisis_v2_runes ORDER BY season_id ASC, stage_id ASC, score ASC, rune_id ASC'),
    getRange: db.prepare('SELECT range_id, direction, grids_json FROM ranges WHERE range_id = ?'),
    allRanges: db.prepare('SELECT range_id, direction, grids_json FROM ranges'),
    getGlossary: db.prepare('SELECT * FROM mechanic_glossary WHERE mechanic_code = ?'),
  };

  // In-memory read-only caches
  let metaCache = null;
  let operatorsListCache = null;
  const operatorSummaryById = new Map();
  const operatorBundleCache = new Map();
  const resolvedStatsCache = new Map();
  const hydratedOpCache = new Map();
  const enemyCache = new Map();
  const primitivesCache = new Map();
  let allPrimitivesCache = null;
  const enemyTagsCache = new Map();
  const rangeCache = new Map();
  const stageBundleCache = new Map();
  let crisisSeasonsCache = null;
  let closed = false;

  function ensureOpen() {
    if (closed) throw new Error('client_db is closed');
  }

  function countTable(table) {
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c || 0);
  }

  function getClientMeta() {
    ensureOpen();
    if (metaCache) return metaCache;
    const kv = {};
    for (const row of stmts.clientMeta.all()) {
      kv[row.key] = row.value;
    }
    const counts = {
      operators: countTable('operators'),
      phases: countTable('operator_phases'),
      skills: countTable('operator_skills'),
      talents: countTable('operator_talents'),
      modules: countTable('operator_modules'),
      summons: countTable('summons'),
      enemies: countTable('enemies'),
      stages: countTable('stages'),
      stageEnemyOverrides: countTable('stage_enemy_overrides'),
      ranges: countTable('ranges'),
      crisisSeasons: countTable('crisis_v2_seasons'),
      crisisRunes: countTable('crisis_v2_runes'),
      mechanics: countTable('entity_mechanics'),
      aliases: countTable('entity_aliases'),
      ftsRows: countTable('fts_search_index'),
      glossary: countTable('mechanic_glossary'),
      manualOverrides: countTable('manual_overrides'),
    };
    metaCache = Object.assign({}, kv, {
      version: kv.data_version || 'unknown',
      dbVersion: kv.data_version || 'unknown',
      schemaVersion: kv.schema_version || 'unknown',
      prtsLicense: kv.prts_license || 'CC BY-NC-SA 4.0 (PRTS Wiki)',
      dbPath,
      counts,
    });
    return metaCache;
  }

  function ensureOperatorsList() {
    ensureOpen();
    if (operatorsListCache) return operatorsListCache;
    const rows = stmts.listOperators.all();
    operatorsListCache = rows.map((r) => {
      const item = {
        charId: r.char_id,
        baseCharId: r.base_char_id || null,
        nameZh: r.name_zh,
        nameEn: r.name_en || '',
        appellation: r.appellation || '',
        profession: r.profession,
        subProfessionId: r.sub_profession_id,
        rarity: Number(r.rarity),
        position: r.position,
        isNotObtainable: Boolean(r.is_not_obtainable),
        tags: safeJsonParse(r.tag_list_json, []),
      };
      operatorSummaryById.set(item.charId, item);
      return item;
    });
    return operatorsListCache;
  }

  function listOperators(filter = {}) {
    const all = ensureOperatorsList();
    if (!filter || typeof filter !== 'object' || Object.keys(filter).length === 0) {
      return all.slice();
    }
    const q = filter.query ? String(filter.query).trim().toLowerCase() : '';
    return all.filter((op) => {
      if (filter.profession && op.profession !== String(filter.profession).toUpperCase()) return false;
      if (filter.subProfessionId && op.subProfessionId !== filter.subProfessionId) return false;
      if (filter.position && op.position !== String(filter.position).toUpperCase()) return false;
      if (filter.rarity != null && op.rarity !== Number(filter.rarity)) return false;
      if (filter.obtainableOnly && op.isNotObtainable) return false;
      if (q && !(
        op.nameZh.toLowerCase().includes(q)
        || op.nameEn.toLowerCase().includes(q)
        || op.charId.toLowerCase().includes(q)
      )) return false;
      return true;
    });
  }

  function parsePrimitiveRow(row) {
    const params = safeJsonParse(row.params_json, {}) || {};
    return sim.primitiveCatalog.normalizePrimitiveEffect({
      charId: row.char_id,
      scope: row.scope,
      scopeId: row.scope_id,
      skillIndex: Number(row.skill_index || 0),
      primitive: row.primitive,
      primitiveZh: row.primitive_zh,
      labelZh: row.label_zh,
      summaryZh: row.summary_zh,
      on: row.on_trigger || 'activate',
      params,
      bbKeys: safeJsonParse(row.bb_keys_json, []),
      source: row.source || 'rule',
      rngRisk: safeJsonParse(row.rng_risk_json, null),
      tags: safeJsonParse(row.tags_json, []),
    });
  }

  function getOperatorPrimitives(charId) {
    ensureOpen();
    if (!charId || !stmts.getOperatorPrimitives) return [];
    if (primitivesCache.has(charId)) return primitivesCache.get(charId);
    const list = stmts.getOperatorPrimitives.all(charId).map(parsePrimitiveRow).filter(Boolean);
    primitivesCache.set(charId, list);
    return list;
  }

  function listAllOperatorPrimitives() {
    ensureOpen();
    if (!stmts.allOperatorPrimitives) return [];
    if (allPrimitivesCache) return allPrimitivesCache;
    allPrimitivesCache = stmts.allOperatorPrimitives.all().map(parsePrimitiveRow).filter(Boolean);
    return allPrimitivesCache;
  }

  function getEnemyMechanicTags(enemyId) {
    ensureOpen();
    if (!enemyId || !stmts.getEnemyMechanicTags) return null;
    if (enemyTagsCache.has(enemyId)) return enemyTagsCache.get(enemyId);
    const row = stmts.getEnemyMechanicTags.get(enemyId);
    const parsed = row
      ? {
        enemyId: row.enemy_id,
        tags: safeJsonParse(row.tags_json, []),
        summaryZh: row.summary_zh || '',
        immunitiesZh: safeJsonParse(row.immunities_zh_json, []),
        threatFlags: safeJsonParse(row.threat_flags_json, {}),
      }
      : null;
    enemyTagsCache.set(enemyId, parsed);
    return parsed;
  }

  function getEnemy(enemyId) {
    ensureOpen();
    if (!enemyId) return null;
    if (enemyCache.has(enemyId)) return enemyCache.get(enemyId);
    const row = stmts.enemyById.get(enemyId);
    if (!row) return null;
    const levelsStats = safeJsonParse(row.levels_stats_json, []);
    const baseAttrs = (levelsStats[0] && levelsStats[0].attributes) || {};
    const rawImm = safeJsonParse(row.immunities_json, {});
    const combatMeta = safeJsonParse(row.combat_meta_json, {});
    const mechanicTags = getEnemyMechanicTags(enemyId);
    const parsed = {
      enemyId: row.enemy_id,
      nameZh: row.name_zh,
      enemyLevel: row.enemy_level,
      level: row.enemy_level,
      races: safeJsonParse(row.race_json, []),
      massLevel: row.mass_level != null ? Number(row.mass_level) : 0,
      tauntLevel: row.taunt_level != null ? Number(row.taunt_level) : 0,
      immunities: normalizeImmunities(rawImm, baseAttrs),
      immunities_json: row.immunities_json,
      levelsStats,
      levels_stats_json: row.levels_stats_json,
      attributes: Object.assign({}, baseAttrs),
      combatMeta,
      combat_meta_json: row.combat_meta_json,
      mechanicTags,
    };
    enemyCache.set(enemyId, parsed);
    return parsed;
  }

  function getOperatorBundle(charId) {
    ensureOpen();
    if (!charId) return null;
    if (operatorBundleCache.has(charId)) return operatorBundleCache.get(charId);
    const row = stmts.getOperator.get(charId);
    if (!row) return null;

    const potentialRanks = safeJsonParse(row.potential_ranks_json, []);
    const combatMeta = safeJsonParse(row.combat_meta_json, {}) || {};
    const skillsMetaById = {};
    for (const sm of (Array.isArray(combatMeta.skills_meta) ? combatMeta.skills_meta : [])) {
      if (sm && sm.skillId) skillsMetaById[sm.skillId] = sm;
    }

    const phases = stmts.getOperatorPhases.all(charId).map((p) => ({
      phaseIndex: Number(p.phase_index),
      phase_index: Number(p.phase_index),
      maxLevel: Number(p.max_level),
      max_level: Number(p.max_level),
      rangeId: p.range_id || null,
      range_id: p.range_id || null,
      attributesKeyFrames: safeJsonParse(p.attributes_keyframes_json, []),
      evolveCost: safeJsonParse(p.evolve_cost_json, []),
    }));

    const skills = stmts.getOperatorSkills.all(charId).map((s) => {
      const metaRef = skillsMetaById[s.skill_id] || {};
      const levels = safeJsonParse(s.levels_json, []);
      const hiddenBlackboardKeys = safeJsonParse(s.hidden_blackboard_keys_json, []);
      return {
        skillId: s.skill_id,
        skill_id: s.skill_id,
        skillIndex: Number(s.skill_index),
        skill_index: Number(s.skill_index),
        nameZh: s.name_zh,
        name_zh: s.name_zh,
        spType: s.sp_type,
        sp_type: s.sp_type,
        skillType: s.skill_type,
        skill_type: s.skill_type,
        rangeId: s.range_id || null,
        levels,
        hiddenBlackboardKeys,
        overrideTokenKey: metaRef.overrideTokenKey || null,
        override_token_key: metaRef.overrideTokenKey || null,
        unlockCond: metaRef.unlockCond || null,
      };
    });

    const talents = stmts.getOperatorTalents.all(charId).map((t) => ({
      talentIndex: Number(t.talent_index),
      talent_index: Number(t.talent_index),
      nameZh: t.name_zh || '',
      name_zh: t.name_zh || '',
      candidates: safeJsonParse(t.candidates_json, []),
      hiddenBlackboardKeys: safeJsonParse(t.hidden_blackboard_keys_json, []),
    }));

    const allModules = stmts.getOperatorModules.all(charId).map((m) => ({
      equipId: m.equip_id,
      equip_id: m.equip_id,
      typeName: m.type_name,
      type_name: m.type_name,
      nameZh: m.name_zh,
      name_zh: m.name_zh,
      isContractValid: Boolean(m.is_contract_valid),
      branch: m.module_branch || null,
      phases: safeJsonParse(m.phases_json, []),
      hiddenBlackboardKeys: safeJsonParse(m.hidden_blackboard_keys_json, []),
    }));
    const contractModules = filterContractModules(allModules);

    const mechanics = stmts.getEntityMechanics.all(charId).map((m) => ({
      mechId: m.mech_id,
      entityType: m.entity_type,
      entityId: m.entity_id,
      subId: m.sub_id,
      mechanicCode: m.mechanic_code || null,
      mechanicKind: m.mechanic_kind,
      tags: safeJsonParse(m.tags_json, []),
      structuredParams: safeJsonParse(m.structured_params_json, null),
      summaryZh: m.summary_zh,
      rawExcerpt: m.raw_excerpt,
      sourceLayer: m.source_layer,
      sourceUrl: m.source_url || null,
      source_url: m.source_url || null,
      sourceRevid: m.source_revid || null,
      discoveredVersion: m.discovered_version || null,
      confidence: Number(m.confidence),
      verificationStatus: m.verification_status,
      patchStatus: m.patch_status,
      updatedAt: m.updated_at,
    }));

    const aliases = stmts.getEntityAliases.all(charId).map((a) => ({
      alias: a.alias,
      aliasType: a.alias_type,
    }));

    const summons = stmts.getOperatorSummons.all(charId).map((sm) => ({
      summonId: sm.summon_id,
      ownerCharId: sm.owner_char_id,
      nameZh: sm.name_zh,
      profession: sm.profession,
      subProfessionId: sm.sub_profession_id,
      position: sm.position,
      phases: safeJsonParse(sm.phases_json, []),
      skills: safeJsonParse(sm.skills_json, []),
      talents: safeJsonParse(sm.talents_json, []),
      combatMeta: safeJsonParse(sm.combat_meta_json, {}),
    }));

    const factions = {
      nationId: combatMeta.nationId || null,
      groupId: combatMeta.groupId || null,
      teamId: combatMeta.teamId || null,
      subPower: combatMeta.subPower || null,
    };

    const operator = {
      charId: row.char_id,
      baseCharId: row.base_char_id || null,
      nameZh: row.name_zh,
      nameEn: row.name_en || '',
      appellation: row.appellation || '',
      profession: row.profession,
      subProfessionId: row.sub_profession_id,
      rarity: Number(row.rarity),
      position: row.position,
      isNotObtainable: Boolean(row.is_not_obtainable),
      tags: safeJsonParse(row.tag_list_json, []),
      factions,
      potentialRanks,
      favorKeyFrames: Array.isArray(combatMeta.favorKeyFrames) ? combatMeta.favorKeyFrames : [],
      trait: combatMeta.trait || null,
      combatMeta,
    };

    const preset = presets.clonePreset(charId);
    const primitives = getOperatorPrimitives(charId);

    // Dual-shape bundle: satisfies both UI (`bundle.operator`, `bundle.modules`, `bundle.mechanics`, `bundle.preset`, `bundle.primitives`)
    // AND `stat_solver.resolveOperatorStats(bundle, build)` directly!
    const bundle = {
      charId: row.char_id,
      char_id: row.char_id,
      nameZh: row.name_zh,
      name_zh: row.name_zh,
      nameEn: row.name_en || '',
      profession: row.profession,
      subProfessionId: row.sub_profession_id,
      sub_profession_id: row.sub_profession_id,
      rarity: Number(row.rarity),
      position: row.position,
      factions,
      primitives,
      potentialRanks,
      potential_ranks_json: row.potential_ranks_json,
      favorKeyFrames: operator.favorKeyFrames,
      trait: operator.trait,
      combatMeta,
      combat_meta_json: row.combat_meta_json,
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
      preset,
    };

    operatorBundleCache.set(charId, bundle);
    return bundle;
  }

  function getOperatorRecordsMap(charIds) {
    ensureOpen();
    const out = {};
    for (const id of (Array.isArray(charIds) ? charIds : [])) {
      if (!id || out[id]) continue;
      const b = getOperatorBundle(id);
      if (b) out[id] = b;
    }
    return out;
  }

  function resolveAliasToCharId(nameOrAlias) {
    ensureOpen();
    if (!nameOrAlias) return null;
    const s = String(nameOrAlias).trim();
    if (!s) return null;
    if (/^char_/.test(s)) {
      ensureOperatorsList();
      return operatorSummaryById.has(s) ? s : null;
    }
    const exact = stmts.aliasExact.all(s, 5).find((r) => r.entity_type === 'operator');
    if (exact) return exact.entity_id;
    ensureOperatorsList();
    const lower = s.toLowerCase();
    for (const op of operatorsListCache) {
      if (op.nameZh.toLowerCase() === lower || op.nameEn.toLowerCase() === lower) return op.charId;
    }
    return null;
  }

  function formatEntityHit(entityType, entityId, matchedAlias, fallbackTitle) {
    if (entityType === 'operator') {
      ensureOperatorsList();
      const op = operatorSummaryById.get(entityId);
      if (op) {
        return {
          entityType: 'operator',
          entityId: op.charId,
          nameZh: op.nameZh,
          subtitle: `${op.rarity}★ ${PROFESSION_ZH[op.profession] || op.profession} · ${op.subProfessionId}`,
          matchedAlias: matchedAlias || null,
        };
      }
    } else if (entityType === 'enemy') {
      const e = getEnemy(entityId);
      if (e) {
        return {
          entityType: 'enemy',
          entityId: e.enemyId,
          nameZh: e.nameZh,
          subtitle: `[${e.enemyLevel}] ${e.enemyId}`,
          matchedAlias: matchedAlias || null,
        };
      }
    } else if (entityType === 'stage') {
      const s = stmts.getStage.get(entityId);
      if (s) {
        return {
          entityType: 'stage',
          entityId: s.stage_id,
          nameZh: s.name_zh || s.code || s.stage_id,
          subtitle: `${s.code} · ${s.is_crisis ? '危机合约' : '基准关卡'}`,
          matchedAlias: matchedAlias || null,
        };
      }
    } else if (entityType === 'glossary') {
      const g = stmts.getGlossary.get(entityId);
      if (g) {
        return {
          entityType: 'glossary',
          entityId: g.mechanic_code,
          nameZh: g.name_zh,
          subtitle: `${g.category}${g.name_en ? ` · ${g.name_en}` : ''}`,
          matchedAlias: matchedAlias || null,
        };
      }
    }
    return {
      entityType: entityType || 'unknown',
      entityId,
      nameZh: fallbackTitle || entityId,
      subtitle: entityType === 'crisis_rune' ? '危机合约词条' : (entityType || ''),
      matchedAlias: matchedAlias || null,
    };
  }

  function searchEntities(query, opts = {}) {
    ensureOpen();
    const q = String(query == null ? '' : query).trim();
    const limit = Math.max(1, Math.min(100, Number(opts.limit) || 25));
    if (!q) return { results: [] };

    const seen = new Map();
    const addCandidate = (entityType, entityId, matchedAlias, score, fallbackTitle) => {
      const key = `${entityType}:${entityId}`;
      const prev = seen.get(key);
      if (!prev || score < prev.score) {
        seen.set(key, { entityType, entityId, matchedAlias, score, fallbackTitle });
      }
    };
    const typeBias = (t) => (t === 'operator' ? 0 : (t === 'stage' ? 1 : (t === 'enemy' ? 2 : 3)));

    // 1. Exact alias match (slang / official_zh / official_en)
    for (const r of stmts.aliasExact.all(q, limit * 2)) {
      const aliasBias = r.alias_type === 'slang' || r.alias_type === 'official_zh' ? 0 : 0.2;
      addCandidate(r.entity_type, r.entity_id, r.alias, 10 + typeBias(r.entity_type) + aliasBias);
    }

    // 2. Prefix alias match
    for (const r of stmts.aliasPrefix.all(`${q}%`, limit * 2)) {
      addCandidate(r.entity_type, r.entity_id, r.alias, 30 + typeBias(r.entity_type));
    }

    // 3. Substring alias match (crucial for CJK partials like 惊蛰 -> 司霆惊蛰)
    for (const r of stmts.aliasContains.all(`%${q}%`, limit * 3)) {
      addCandidate(r.entity_type, r.entity_id, r.alias, 50 + typeBias(r.entity_type));
    }

    // 4. Direct operator table LIKE fallback (handles char_id / name_en partials)
    for (const r of stmts.opLike.all(`%${q}%`, `%${q}%`, `%${q}%`, limit)) {
      addCandidate('operator', r.char_id, r.name_zh, 55, r.name_zh);
    }

    // 5. FTS5 search across operators, enemies, stages, mechanics, glossary, crisis_runes
    try {
      const phrase = escapeFtsPhrase(q);
      for (const r of stmts.ftsPhrase.all(phrase, limit * 3)) {
        const generalBonus = r.sub_id === 'general' ? 0 : 12;
        addCandidate(r.entity_type, r.entity_id, r.aliases || null, 70 + generalBonus + typeBias(r.entity_type), r.title);
      }
    } catch (_) {
      // Malformed FTS syntax ignored safely
    }

    const sorted = [...seen.values()]
      .sort((a, b) => a.score - b.score || a.entityId.localeCompare(b.entityId))
      .slice(0, limit);

    return {
      results: sorted.map((c) => formatEntityHit(c.entityType, c.entityId, c.matchedAlias, c.fallbackTitle)),
    };
  }

  function listStages() {
    ensureOpen();
    return stmts.listStages.all().map((r) => {
      const ws = safeJsonParse(r.waves_summary_json, {}) || {};
      const refCount = Array.isArray(ws.enemy_db_refs) ? ws.enemy_db_refs.length : 0;
      const enemyCount = Number(r.override_count) || refCount;
      return {
        stageId: r.stage_id,
        code: r.code || r.stage_id,
        name: r.name_zh || r.code || r.stage_id,
        nameZh: r.name_zh || r.code || r.stage_id,
        zoneId: r.zone_id || null,
        stageType: r.stage_type || null,
        dangerLevel: r.danger_level || null,
        levelId: r.level_id || null,
        isCrisis: Boolean(r.is_crisis),
        moveMultiplier: Number(r.move_multiplier != null ? r.move_multiplier : 0.5),
        enemyCount,
        runeCount: Number(r.rune_count || 0),
        hasMap: Boolean(r.has_map),
        source: 'db',
      };
    });
  }

  function getStageBundle(stageId) {
    ensureOpen();
    if (!stageId) return null;
    if (stageBundleCache.has(stageId)) return stageBundleCache.get(stageId);
    const row = stmts.getStage.get(stageId);
    if (!row) return null;

    const mapData = normalizeMapData(safeJsonParse(row.map_data_json, null));
    const parsedRoutes = safeJsonParse(row.routes_json, null);
    const routes = Array.isArray(parsedRoutes)
      ? parsedRoutes
      : (parsedRoutes && Array.isArray(parsedRoutes.routes) ? parsedRoutes.routes : []);
    const extraRoutes = parsedRoutes && Array.isArray(parsedRoutes.extra_routes) ? parsedRoutes.extra_routes : [];

    const parsedWaves = safeJsonParse(row.waves_json, null);
    const waves = Array.isArray(parsedWaves)
      ? parsedWaves
      : (parsedWaves && Array.isArray(parsedWaves.waves) ? parsedWaves.waves : []);
    const branches = parsedWaves && parsedWaves.branches ? parsedWaves.branches : {};

    const innateRunes = safeJsonParse(row.runes_json, []);
    const wavesSummary = safeJsonParse(row.waves_summary_json, {}) || {};
    const moveMultiplier = Number(row.move_multiplier != null ? row.move_multiplier : 0.5);

    const crisisRunes = stmts.getStageCrisisRunes.all(stageId)
      .map(normalizeCrisisRuneRow)
      .sort((a, b) => a.sortId - b.sortId || a.score - b.score || a.runeId.localeCompare(b.runeId));

    const overrideRows = stmts.getStageOverrides.all(stageId);
    const overrides = [];
    const enemies = [];
    const seenEnemyIds = new Set();

    for (const o of overrideRows) {
      const levelsStats = safeJsonParse(o.levels_stats_json, []);
      const levelIdx = Math.max(0, Math.min(levelsStats.length - 1, Number(o.level_index || 0)));
      const baseLevel = levelsStats[levelIdx] || levelsStats[0] || {};
      const baseAttrs = Object.assign({}, baseLevel.attributes || {});
      const overwrittenAttrs = safeJsonParse(o.overwritten_attrs_json, null);
      const overwrittenImm = safeJsonParse(o.overwritten_immunities_json, null);
      const overwrittenBb = safeJsonParse(o.overwritten_blackboard_json, null);
      const effectiveAttrs = Object.assign({}, baseAttrs, overwrittenAttrs || {});
      const baseImm = safeJsonParse(o.immunities_json, {});
      const immunities = normalizeImmunities(Object.assign({}, baseImm, overwrittenImm || {}), effectiveAttrs);
      const combatMeta = safeJsonParse(o.combat_meta_json, {});

      overrides.push({
        stageId: o.stage_id,
        enemyId: o.enemy_id,
        levelIndex: Number(o.level_index || 0),
        overwrittenAttrs,
        overwrittenImmunities: overwrittenImm,
        overwrittenBlackboard: overwrittenBb,
      });

      if (!seenEnemyIds.has(o.enemy_id)) {
        seenEnemyIds.add(o.enemy_id);
        enemies.push({
          enemyId: o.enemy_id,
          nameZh: o.name_zh,
          name: o.name_zh,
          enemyLevel: o.enemy_level,
          level: o.enemy_level,
          levelIndex: Number(o.level_index || 0),
          massLevel: o.mass_level != null ? Number(o.mass_level) : 0,
          tauntLevel: o.taunt_level != null ? Number(o.taunt_level) : 0,
          races: safeJsonParse(o.race_json, []),
          baseAttributes: baseAttrs,
          attributes: effectiveAttrs,
          overwrittenAttrs,
          overwrittenBlackboard: overwrittenBb,
          immunities,
          immunities_json: o.immunities_json,
          levelsStats,
          levels_stats_json: o.levels_stats_json,
          combatMeta,
          combat_meta_json: o.combat_meta_json,
          countInStage: (wavesSummary.enemy_counts && wavesSummary.enemy_counts[o.enemy_id]) || 0,
        });
      }
    }

    const stage = {
      stageId: row.stage_id,
      code: row.code || row.stage_id,
      name: row.name_zh || row.code || row.stage_id,
      nameZh: row.name_zh || row.code || row.stage_id,
      zoneId: row.zone_id || null,
      stageType: row.stage_type || null,
      dangerLevel: row.danger_level || null,
      levelId: row.level_id || null,
      isCrisis: Boolean(row.is_crisis),
      moveMultiplier,
      options: {
        initialCost: 10,
        maxCost: 99,
        costIncreaseTime: 1,
        moveMultiplier,
      },
      innateRunes,
      wavesSummary,
      source: 'db',
    };

    const bundle = {
      stage,
      mapData,
      routes,
      extraRoutes,
      waves,
      branches,
      moveMultiplier,
      overrides,
      enemies,
      crisisRunes,
    };
    stageBundleCache.set(stageId, bundle);
    return bundle;
  }

  function listCrisisSeasons() {
    ensureOpen();
    if (crisisSeasonsCache) return crisisSeasonsCache;
    const allRunes = stmts.allCrisisRunes.all().map(normalizeCrisisRuneRow);
    const runesBySeason = new Map();
    for (const r of allRunes) {
      const sid = r.seasonId || 'unknown';
      if (!runesBySeason.has(sid)) runesBySeason.set(sid, []);
      runesBySeason.get(sid).push(r);
    }
    crisisSeasonsCache = stmts.listCrisisSeasons.all().map((s) => {
      const runes = (runesBySeason.get(s.season_id) || [])
        .slice()
        .sort((a, b) => (a.stageId || '').localeCompare(b.stageId || '') || a.sortId - b.sortId || a.score - b.score);
      const runesByStage = {};
      const stageIdSet = new Set();
      if (s.stage_id) stageIdSet.add(s.stage_id);
      for (const r of runes) {
        if (r.stageId) {
          stageIdSet.add(r.stageId);
          if (!runesByStage[r.stageId]) runesByStage[r.stageId] = [];
          runesByStage[r.stageId].push(r);
        }
      }
      return {
        seasonId: s.season_id,
        nameZh: s.name_zh || s.season_id,
        stageId: s.stage_id || null,
        stageIds: [...stageIdSet],
        runes,
        runesByStage,
        source: 'db',
      };
    });
    return crisisSeasonsCache;
  }

  function getRangeGrid(rangeId) {
    ensureOpen();
    if (!rangeId) return null;
    if (rangeCache.has(rangeId)) return rangeCache.get(rangeId);
    const row = stmts.getRange.get(rangeId);
    if (!row) return null;
    const res = {
      rangeId: row.range_id,
      direction: row.direction != null ? Number(row.direction) : 1,
      grids: safeJsonParse(row.grids_json, []),
    };
    rangeCache.set(rangeId, res);
    return res;
  }

  function getAllRangeGrids() {
    ensureOpen();
    const out = {};
    for (const row of stmts.allRanges.all()) {
      const r = {
        rangeId: row.range_id,
        direction: row.direction != null ? Number(row.direction) : 1,
        grids: safeJsonParse(row.grids_json, []),
      };
      rangeCache.set(r.rangeId, r);
      out[r.rangeId] = r;
    }
    return out;
  }

  function resolveOperatorStatsCached(charId, build) {
    const dbRec = getOperatorBundle(charId);
    if (!dbRec) return null;
    const b = build || {};
    const key = `${charId}|${b.elite ?? ''}|${b.level ?? ''}|${b.potential ?? ''}|${b.trust ?? ''}|${b.skillIndex ?? ''}|${b.skillLevel ?? ''}|${b.moduleId ?? ''}|${b.moduleLevel ?? ''}`;
    let hit = resolvedStatsCache.get(key);
    if (!hit) {
      hit = resolveOperatorStats(dbRec, b);
      if (resolvedStatsCache.size > 4096) resolvedStatsCache.clear();
      resolvedStatsCache.set(key, hit);
    }
    return hit;
  }

  /**
   * Hydrate a playbook against real `akmujica_client.db` operator records and
   * enemy records before calling `sim.simulatePlaybook`.
   *
   * When `opts.overridesByCharId` is present (e.g. from `probeDowngrades` or
   * `matchGuildRoster`), resolves exact real-DB stats (`atk`, `maxHp`, `def`,
   * `cost`, `respawnTime`, `spInit`, `spCost`, `durationSec`, module bonuses)
   * while preserving preset tactical primitives (`effects`, `mods`, `auras`).
   */
  function hydratePlaybookForSim(playbook, opts = {}) {
    ensureOpen();
    const pb = playbook || {};
    const ovByChar = (opts && opts.overridesByCharId) || null;
    const customResolveStats = (opts && typeof opts.resolveOperatorStats === 'function') ? opts.resolveOperatorStats : null;
    const customGetEnemy = (opts && typeof opts.getEnemy === 'function') ? opts.getEnemy : null;
    const customGetPrimitives = (opts && typeof opts.getOperatorPrimitives === 'function') ? opts.getOperatorPrimitives : null;
    const rawOps = Array.isArray(pb.operators) ? pb.operators : [];

    const hydratedOps = rawOps.map((op) => {
      const charId = op.charId || op.presetId || (op.build && op.build.charId) || (op.stats && op.stats.charId);
      const mergedBuild = Object.assign(
        { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: op.skillIndex || 3, skillLevel: 10, moduleId: op.moduleId || null, moduleLevel: op.moduleId ? 3 : 0 },
        op.build || {},
        (ovByChar && charId && ovByChar[charId]) ? ovByChar[charId] : {}
      );
      if (op.skillIndex != null && (!op.build || op.build.skillIndex == null) && !(ovByChar && charId && ovByChar[charId] && ovByChar[charId].skillIndex != null)) {
        mergedBuild.skillIndex = op.skillIndex;
      }

      // Fast-path cache when op has no custom inline skill overrides or hot-update resolver
      const canCache = charId && !op.skill && !op.stats && !customResolveStats && !customGetPrimitives;
      const cacheKey = canCache
        ? `${op.unitId || charId}|${charId}|${op.presetId || ''}|${op.tile ? op.tile.join(',') : ''}|${mergedBuild.elite}|${mergedBuild.level}|${mergedBuild.potential}|${mergedBuild.trust}|${mergedBuild.skillIndex}|${mergedBuild.skillLevel}|${mergedBuild.moduleId || ''}|${mergedBuild.moduleLevel}`
        : null;
      if (cacheKey && hydratedOpCache.has(cacheKey)) {
        return hydratedOpCache.get(cacheKey);
      }

      const resolved = charId
        ? (customResolveStats ? customResolveStats(charId, mergedBuild) : resolveOperatorStatsCached(charId, mergedBuild))
        : null;
      if (!resolved) {
        return Object.assign({}, op, { build: mergedBuild });
      }

      const card = presets.getPreset(op.presetId || charId);
      const skillIndex = resolved.build.skillIndex;
      const skillCard = card ? (card.skills[skillIndex] || card.skills[card.defaultSkillIndex]) : null;
      const combat = (card && card.combat) || {};

      // Compiled bilingual primitives for full 473-operator coverage (when no hand-crafted preset/inline effects exist, or user verified override exists)
      const allPrims = charId
        ? (customGetPrimitives ? customGetPrimitives(charId) : getOperatorPrimitives(charId))
        : [];
      const skillPrims = allPrims.filter((p) => p.scope === 'skill' && (p.skillIndex === skillIndex || (resolved.skillId && p.scopeId === resolved.skillId)));
      // Strictly bind ONLY the currently equipped contract module (X / Y / Δ) when moduleLevel > 0;
      // never mix unequipped module branches into simulation passive effects.
      const activeModId = (resolved.build && resolved.build.moduleLevel > 0 && resolved.build.moduleId)
        ? String(resolved.build.moduleId)
        : null;
      const passivePrims = allPrims.filter((p) => (
        p.scope === 'talent'
        || (p.scope === 'module' && activeModId && p.scopeId === activeModId)
      ));
      const hasVerifiedSkillOverride = skillPrims.some((p) => p.source === 'verified');

      let defaultEffects = (skillCard && Array.isArray(skillCard.effects)) ? skillCard.effects : [];
      let inferredMods = (skillCard && skillCard.mods) ? Object.assign({}, skillCard.mods) : {};
      let inferredDamageType = combat.damageType || (resolved.profession === 'CASTER' ? 'ARTS' : 'PHYSICAL');

      if ((!skillCard || hasVerifiedSkillOverride) && skillPrims.length) {
        defaultEffects = skillPrims;
        const dmgPrim = skillPrims.find((p) => p.primitive === 'DAMAGE_HIT');
        if (dmgPrim) {
          if (dmgPrim.damageType) inferredDamageType = dmgPrim.damageType;
          if (typeof dmgPrim.atkPct === 'number' && inferredMods.atkPct == null) inferredMods.atkPct = dmgPrim.atkPct;
          if (typeof dmgPrim.atkScale === 'number' && inferredMods.atkScale == null) inferredMods.atkScale = dmgPrim.atkScale;
          if (typeof dmgPrim.maxTargets === 'number' && inferredMods.maxTargets == null) inferredMods.maxTargets = dmgPrim.maxTargets;
        }
      }

      // Merge real DB skill SP/duration with preset/compiled tactical primitives (effects/mods)
      const mergedSkill = Object.assign(
        {},
        skillCard || {},
        {
          skillId: resolved.skillId || (skillCard && skillCard.skillId) || null,
          name: resolved.skillName || (skillCard && skillCard.name) || '技能',
          spType: resolved.spType || (skillCard && skillCard.spType) || 'INCREASE_WITH_TIME',
          skillType: resolved.skillType || (skillCard && skillCard.skillType) || 'MANUAL',
          spInit: resolved.skillId ? resolved.spInit : (skillCard ? skillCard.spInit : 0),
          spCost: resolved.skillId ? resolved.spCost : (skillCard ? skillCard.spCost : 30),
          durationSec: resolved.skillId ? resolved.durationSec : (skillCard ? skillCard.durationSec : 15),
          maxChargeTime: resolved.skillId ? resolved.maxChargeTime : (skillCard ? skillCard.maxChargeTime : 1),
          blackboard: Object.assign({}, (skillCard && skillCard.blackboard) || {}, resolved.skillBlackboard || {}),
          effects: defaultEffects,
          mods: inferredMods,
        },
        op.skill || {}
      );

      // Reflect real DB skill-level scaling on preset damage/ATK multipliers when skillLevel < 10
      if (skillCard && skillCard.mods && resolved.skillBlackboard) {
        const mods = Object.assign({}, skillCard.mods, (op.skill && op.skill.mods) || {});
        const bb = resolved.skillBlackboard;
        if (typeof bb.atk === 'number' && typeof skillCard.mods.atkPct === 'number') mods.atkPct = bb.atk;
        if (typeof bb.atk_scale === 'number' && typeof skillCard.mods.atkScale === 'number' && !skillCard.isPowerStrike) {
          mods.atkScale = bb.atk_scale;
        }
        if (typeof bb['attack@atk_scale_3'] === 'number' && typeof skillCard.mods.atkScale === 'number') {
          mods.atkScale = bb['attack@atk_scale_3'];
        }
        if (typeof bb['attack@atk_scale_s1'] === 'number' && Array.isArray(mergedSkill.effects)) {
          mergedSkill.effects = mergedSkill.effects.map((ef) => (
            ef.primitive === 'DAMAGE_HIT' ? Object.assign({}, ef, { atkScale: bb['attack@atk_scale_s1'] }) : ef
          ));
        }
        mergedSkill.mods = mods;
      }

      // Copy entry cleanly without `presetId` on the hydrated clone so `forward_sim`
      // uses our exact DB-resolved `stats` and `skill` directly without overwriting SP/duration!
      const hydrated = Object.assign(
        { baselineAspd: 100, damageType: inferredDamageType },
        combat,
        op,
        {
          unitId: op.unitId || charId,
          charId,
          profession: resolved.profession,
          subProfessionId: resolved.subProfessionId,
          position: resolved.position,
          build: resolved.build,
          stats: resolved,
          skill: mergedSkill,
          talentEffects: Array.isArray(op.talentEffects) ? op.talentEffects : passivePrims,
        }
      );
      delete hydrated.presetId;
      delete hydrated.operatorRecord;
      if (cacheKey) {
        if (hydratedOpCache.size > 4096) hydratedOpCache.clear();
        hydratedOpCache.set(cacheKey, hydrated);
      }
      return hydrated;
    });

    // Hydrate enemies that only carry enemyId (or merge DB/overlay immunities/attributes when missing)
    const rawEnemies = Array.isArray(pb.enemies) ? pb.enemies : [];
    let needsEnemyHydrate = false;
    for (let i = 0; i < rawEnemies.length; i++) {
      const e = rawEnemies[i];
      if (!(e.attributes && e.immunities) || customGetEnemy) { needsEnemyHydrate = true; break; }
    }
    const hydratedEnemies = needsEnemyHydrate
      ? rawEnemies.map((e) => {
        if (!customGetEnemy && e.attributes && Object.keys(e.attributes).length > 0 && e.immunities) return e;
        const dbE = e.enemyId ? (customGetEnemy ? customGetEnemy(e.enemyId) : getEnemy(e.enemyId)) : null;
        if (!dbE) return e;
        return Object.assign({}, e, {
          name: e.name || dbE.nameZh,
          level: e.level || dbE.enemyLevel,
          attributes: Object.assign({}, dbE.attributes, e.attributes || {}),
          immunities: Object.assign({}, dbE.immunities, e.immunities || {}),
        });
      })
      : rawEnemies;

    return Object.assign({}, pb, {
      operators: hydratedOps,
      enemies: hydratedEnemies,
    });
  }

  /**
   * Run `sim.simulatePlaybook` backed by real `akmujica_client.db` hydration.
   */
  function simulateWithDb(playbook, opts = {}) {
    const hydrated = hydratePlaybookForSim(playbook, opts);
    // overridesByCharId already applied during hydration; preserve costDeltaByCharId & other opts
    const simOpts = Object.assign({}, opts);
    delete simOpts.overridesByCharId;
    delete simOpts.resolveOperatorStats;
    delete simOpts.getEnemy;
    return sim.simulatePlaybook(hydrated, simOpts);
  }

  /**
   * Build a realistic, 100%-real-DB passing default playbook on a real crisis stage
   * (`level_recalrune_02-04`, with real mapData, routes, waves, 21 crisis_v2_runes,
   * moveMultiplier=0.5, and 10 real CC operators exercising all 6 tactical intents).
   */
  function buildDefaultDemoPlaybook() {
    ensureOpen();
    const stageBundle = getStageBundle(DEFAULT_DEMO_STAGE_ID) || getStageBundle(listStages()[0].stageId);
    const stageId = stageBundle.stage.stageId;
    const moveMultiplier = stageBundle.moveMultiplier || 0.5;

    // Helper: pick highest contract-valid module equipId from DB
    const firstValidMod = (charId) => {
      const b = getOperatorBundle(charId);
      if (!b || !b.contractModules.length) return null;
      return b.contractModules[0].equipId;
    };

    const opSpec = (charId, role, skillIndex, tile, extra = {}) => {
      const b = getOperatorBundle(charId);
      const maxLevel = b && b.phases.length ? b.phases[b.phases.length - 1].maxLevel : 90;
      const modId = extra.moduleId !== undefined ? extra.moduleId : firstValidMod(charId);
      return Object.assign({
        unitId: charId,
        charId,
        presetId: presets.getPreset(charId) ? charId : undefined,
        nameZh: b ? b.nameZh : charId,
        profession: b ? b.profession : 'WARRIOR',
        role,
        skillIndex,
        moduleId: modId,
        tile,
        build: {
          charId,
          elite: 2,
          level: maxLevel,
          potential: 6,
          trust: 100,
          skillIndex,
          skillLevel: 10,
          moduleId: modId,
          moduleLevel: modId ? 3 : 0,
        },
      }, extra);
    };

    // Real deployable tiles on level_recalrune_02-04 (12x8):
    //   MELEE lanes: y=1 (cols 3..10), y=3 (cols 4..10), y=4 (cols 4..10), y=6 (cols 3..10)
    //   RANGED high ground: y=2 (cols 2..10), y=5 (cols 2..10)
    const operators = [
      opSpec('char_151_myrtle', 'vanguard', 1, [4, 6]),
      opSpec('char_4087_ines', 'vanguard', 1, [5, 6]),
      opSpec('char_222_bpipe', 'vanguard', 3, [6, 6]),
      opSpec('char_2025_shu', 'support', 3, [6, 4]),
      opSpec('char_2026_yu', 'support', 2, [7, 4]),
      opSpec('char_4056_titi', 'support', 3, [6, 5]),
      opSpec('char_1043_leizi2', 'sub_dps', 1, [8, 4]),
      opSpec('char_1042_phatm2', 'sub_dps', 2, [5, 5]),
      opSpec('char_4133_logos', 'main_dps', 3, [7, 5]),
      opSpec('char_1035_wisdel', 'main_dps', 3, [8, 5]),
    ];

    // Real enemies from level_recalrune_02-04 (real DB stats & immunities)
    const enemyMap = new Map(stageBundle.enemies.map((e) => [e.enemyId, e]));
    const pickEnemy = (id, instId, spawnFrame, route) => {
      const dbE = enemyMap.get(id) || getEnemy(id);
      return {
        id: instId,
        enemyId: id,
        name: dbE ? dbE.nameZh : id,
        level: dbE ? dbE.enemyLevel : 'NORMAL',
        waveId: 'wave_1',
        spawnFrame,
        attributes: Object.assign({}, dbE ? dbE.attributes : { maxHp: 5000, atk: 400, def: 100, magicResistance: 20, moveSpeed: 0.8 }),
        immunities: Object.assign({}, dbE ? dbE.immunities : {}),
        route,
      };
    };

    // Real lane paths matching level_recalrune_02-04 routes:
    // Upper lane (y=6): spawn (0,6) -> (11,6)
    const laneUpper = {
      motionMode: 'WALK',
      startPosition: { col: 0, row: 6 },
      checkpoints: [{ type: 'MOVE', position: { col: 6, row: 6 }, time: 0 }],
      endPosition: { col: 11, row: 6 },
    };
    // Center lane (y=4): spawn (2,4) -> (6,4) -> (8,4) -> (11,4)
    const laneCenter = {
      motionMode: 'WALK',
      startPosition: { col: 2, row: 4 },
      checkpoints: [
        { type: 'MOVE', position: { col: 6, row: 4 }, time: 0 },
        { type: 'MOVE', position: { col: 8, row: 4 }, time: 0 },
      ],
      endPosition: { col: 11, row: 4 },
    };

    const enemies = [
      pickEnemy('enemy_1267_nhpbr_2', 'nhpbr_1', 60, laneUpper),     // 萨卡兹枯朽战士组长 (NORMAL, 5500 HP)
      pickEnemy('enemy_1268_nhnrs_2', 'nhnrs_1', 150, laneUpper),    // 萨卡兹枯朽术师组长 (NORMAL, 8000 HP)
      pickEnemy('enemy_1272_nhtank', 'nhtank_1', 510, laneCenter),   // 萨卡兹枯朽战车 (ELITE, 12000 HP)
      pickEnemy('enemy_1275_dwlock_2', 'dwlock_1', 580, laneCenter), // 萨卡兹王庭军精锐术师 (ELITE, 14000 HP)
      pickEnemy('enemy_1271_nhkodo_2', 'nhkodo_1', 640, laneCenter), // 萨卡兹枯朽吸纳者 (ELITE, 40000 HP)
    ];

    // Pick 1 real moderate crisis rune from DB for this stage (`enemy_maxhp_2`: +20% HP, 2分)
    const selectedRune = stageBundle.crisisRunes.find((r) => r.shortId === 'enemy_maxhp_2') || null;
    const activeRunes = selectedRune ? [selectedRune] : [];

    // Multi-intent timeline exercising ALL 6 required tactical intents:
    //   1. ASAP_ON_DP          (deploy vanguards & core squad as DP arrives)
    //   2. READY_ON_SP         (trigger Myrtle S1, Bagpipe S3, Titi S3, Logos S3, Wisdel S3)
    //   3. READY_ON_CHARGE_K   (Leizi2 S1 at k=2 charges)
    //   4. INTERCEPT_AT_TILE   (Shu S3 sow-return intercepting nhtank_1 at [6,4])
    //   5. CHAIN_AFTER_SPAN    (Yu S2 force-teleport chaining after Shu S3)
    //   6. RETREAT_AFTER_SKILL (Myrtle & Bagpipe full-refund retreat after skill)
    const actions = [
      { id: 'act_myrtle_dep', unitId: 'char_151_myrtle', action: 'deploy', intent: { kind: 'ASAP_ON_DP' }, autoPause: true },
      { id: 'act_ines_dep', unitId: 'char_4087_ines', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_myrtle_dep' } },
      { id: 'act_myrtle_s1', unitId: 'char_151_myrtle', action: 'skill', intent: { kind: 'READY_ON_SP' }, autoPause: true },
      { id: 'act_bpipe_dep', unitId: 'char_222_bpipe', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_ines_dep' } },
      { id: 'act_shu_dep', unitId: 'char_2025_shu', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_bpipe_dep' }, autoPause: true },
      { id: 'act_yu_dep', unitId: 'char_2026_yu', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_shu_dep' } },
      { id: 'act_titi_dep', unitId: 'char_4056_titi', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_yu_dep' } },
      { id: 'act_phatm2_dep', unitId: 'char_1042_phatm2', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_titi_dep' } },
      { id: 'act_leizi2_dep', unitId: 'char_1043_leizi2', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_phatm2_dep' } },
      { id: 'act_bpipe_s3', unitId: 'char_222_bpipe', action: 'skill', intent: { kind: 'READY_ON_SP' } },
      { id: 'act_logos_dep', unitId: 'char_4133_logos', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_leizi2_dep' }, autoPause: true },
      { id: 'act_wisdel_dep', unitId: 'char_1035_wisdel', action: 'deploy', intent: { kind: 'ASAP_ON_DP', after: 'act_logos_dep' }, autoPause: true },
      { id: 'act_myrtle_ret', unitId: 'char_151_myrtle', action: 'retreat', intent: { kind: 'RETREAT_AFTER_SKILL', afterActionId: 'act_myrtle_s1', offsetFrames: 15 } },
      { id: 'act_bpipe_ret', unitId: 'char_222_bpipe', action: 'retreat', intent: { kind: 'RETREAT_AFTER_SKILL', afterActionId: 'act_bpipe_s3', offsetFrames: 15 } },
      { id: 'act_shu_s3', unitId: 'char_2025_shu', action: 'skill', intent: { kind: 'INTERCEPT_AT_TILE', enemyId: 'nhtank_1', tile: [6, 4], leadFrames: 18 }, params: { sowTiles: [[6, 4]] }, autoPause: true },
      { id: 'act_yu_s2', unitId: 'char_2026_yu', action: 'skill', intent: { kind: 'CHAIN_AFTER_SPAN', afterActionId: 'act_shu_s3', span: 'skill', offsetFrames: -300 }, autoPause: true },
      { id: 'act_titi_s3', unitId: 'char_4056_titi', action: 'skill', intent: { kind: 'READY_ON_SP', notBefore: 900 } },
      { id: 'act_logos_s3', unitId: 'char_4133_logos', action: 'skill', intent: { kind: 'READY_ON_SP', notBefore: 920 }, autoPause: true },
      { id: 'act_wisdel_s3', unitId: 'char_1035_wisdel', action: 'skill', intent: { kind: 'READY_ON_SP', notBefore: 960 } },
      { id: 'act_leizi2_s1', unitId: 'char_1043_leizi2', action: 'skill', intent: { kind: 'READY_ON_CHARGE_K', k: 2, fireCount: 2, notBefore: 940 } },
    ];

    return {
      id: 'default',
      name: `${stageBundle.stage.code} · 酒神缇缇十人危机协同轴`,
      stageId,
      stage: {
        stageId,
        code: stageBundle.stage.code,
        name: stageBundle.stage.nameZh,
        options: {
          initialCost: 18,
          maxCost: 99,
          costIncreaseTime: 0.5,
          moveMultiplier,
        },
        runes: activeRunes,
        forbiddenTiles: [],
      },
      mainDps: ['char_4133_logos', 'char_1035_wisdel'],
      maxFrames: 2100,
      operators,
      enemies,
      actions,
      objectives: {
        allowLeaks: false,
        kills: [
          { enemyId: 'nhpbr_1', byFrame: 760 },
          { enemyId: 'nhtank_1', byFrame: 1320 },
          { enemyId: 'nhkodo_1', byFrame: 1930 },
        ],
        controlWindows: [],
      },
      windupFrames: [
        { charId: 'char_1042_phatm2', skillId: 'skchr_phatm2_2', windupFrames: 12, baselineAspd: 100, recordedAt: '2026-12-25T00:00:00Z' },
        { charId: 'char_2025_shu', skillId: 'skchr_shu_3', windupFrames: 9, baselineAspd: 100, recordedAt: '2026-12-25T00:00:00Z' },
      ],
    };
  }

  /**
   * Generate `count` (default 50) realistic mixed Skland (`potentialRank: 0..5`)
   * and MAA (`potential: 1..6`) accounts normalized through `roster.importAccounts`,
   * spanning all 4 match tiers against the given playbook (or default demo playbook).
   */
  function generateDemoAccounts(count = 50, playbook = null) {
    ensureOpen();
    // eslint-disable-next-line global-require
    const roster = require('../roster');
    const pb = playbook || buildDefaultDemoPlaybook();
    const squad = (pb.operators || []).map((o) => {
      const cid = o.charId || o.presetId;
      const b = getOperatorBundle(cid);
      const maxLevel = b && b.phases.length ? b.phases[b.phases.length - 1].maxLevel : 90;
      const modId = o.moduleId || (o.build && o.build.moduleId) || (b && b.contractModules[0] && b.contractModules[0].equipId) || null;
      const skills = b ? b.skills.map((s) => s.skillId) : [];
      return {
        charId: cid,
        nameZh: b ? b.nameZh : cid,
        rarity: b ? b.rarity : 6,
        maxLevel,
        skillIndex: o.skillIndex || (o.build && o.build.skillIndex) || 3,
        skills,
        modId,
      };
    });

    const n = Math.max(4, Math.min(200, Math.trunc(Number(count) || 50)));
    const rawPayloads = [];
    const names = [];

    for (let i = 0; i < n; i++) {
      const bucket = i % 10;
      // 0,1,2 -> Skland DIRECT_READY (30%)
      // 3,4,5 -> MAA NEEDS_VERIFY_MASTERY_MOD (30%)
      // 6,7   -> Skland TRAINABLE (20%)
      // 8,9   -> Skland/MAA HARD_POT_BLOCKED (20%)
      const idxLabel = String(i + 1).padStart(2, '0');

      if (bucket <= 2) {
        // Skland full/high-spec (one op may borrow friend support on bucket===2)
        const nick = `森空岛-满配号#${idxLabel}`;
        names.push(nick);
        const chars = [];
        squad.forEach((s, si) => {
          if (bucket === 2 && si === 9) return; // missing 1 op -> covered by +1 friend support!
          const potRank = bucket === 0 ? 5 : (si < 3 ? 5 : 4); // Skland 0..5!
          chars.push({
            charId: s.charId,
            evolvePhase: 2,
            level: s.maxLevel,
            potentialRank: potRank,
            favorPercent: 200,
            mainSkillLvl: 7,
            skills: s.skills.map((sid) => ({ id: sid, specializeLevel: 3 })),
            equip: s.modId ? [{ id: s.modId, level: 3 }] : [],
            defaultEquipId: s.modId || null,
          });
        });
        rawPayloads.push({ nickName: nick, data: { chars } });
      } else if (bucket <= 5) {
        // MAA high-spec (potential 1..6, no mastery/module fields -> NEEDS_VERIFY_MASTERY_MOD)
        const nick = `MAA-高潜号#${idxLabel}`;
        names.push(nick);
        const opers = [];
        squad.forEach((s, si) => {
          const own = !(bucket === 5 && si === 8); // missing 1 op -> +1 friend support
          opers.push({
            id: s.charId,
            name: s.nameZh,
            own,
            rarity: s.rarity,
            elite: 2,
            level: s.maxLevel,
            potential: bucket === 3 ? 6 : 5, // MAA 1..6!
          });
        });
        rawPayloads.push({ name: nick, sourceFormat: 'maa', opers });
      } else if (bucket <= 7) {
        // Skland trainable: good potential (potRank 5 => pot 6) but E1 / Skill Lv7 / Mod 0 on key ops!
        const nick = `森空岛-待补练号#${idxLabel}`;
        names.push(nick);
        const chars = squad.map((s, si) => {
          const needsTrain = (si === 8 || si === 9); // Logos & Wisdel only E1 Lv60 / S7 / no module
          return {
            charId: s.charId,
            evolvePhase: needsTrain ? 1 : 2,
            level: needsTrain ? 60 : s.maxLevel,
            potentialRank: 5,
            favorPercent: 150,
            mainSkillLvl: 7,
            skills: s.skills.map((sid) => ({ id: sid, specializeLevel: needsTrain ? 0 : 3 })),
            equip: (!needsTrain && s.modId) ? [{ id: s.modId, level: 3 }] : [],
            defaultEquipId: (!needsTrain && s.modId) ? s.modId : null,
          };
        });
        rawPayloads.push({ nickName: nick, data: { chars } });
      } else {
        // HARD_POT_BLOCKED: missing 2-3 core operators (cannot be covered by +1 friend support)
        const isMaa = bucket === 9;
        const nick = `${isMaa ? 'MAA' : '森空岛'}-缺员号#${idxLabel}`;
        names.push(nick);
        const dropSet = new Set([7, 8, 9]); // missing Tragodia, Logos, Wisdel
        if (isMaa) {
          const opers = squad.map((s, si) => ({
            id: s.charId,
            name: s.nameZh,
            own: !dropSet.has(si),
            rarity: s.rarity,
            elite: 2,
            level: 60,
            potential: 1,
          }));
          rawPayloads.push({ name: nick, sourceFormat: 'maa', opers });
        } else {
          const chars = squad.filter((_, si) => !dropSet.has(si)).map((s) => ({
            charId: s.charId,
            evolvePhase: 2,
            level: 60,
            potentialRank: 0, // pot 1
            favorPercent: 100,
            mainSkillLvl: 7,
            skills: s.skills.map((sid) => ({ id: sid, specializeLevel: 0 })),
            equip: [],
          }));
          rawPayloads.push({ nickName: nick, data: { chars } });
        }
      }
    }

    const imported = roster.importAccounts(rawPayloads, { names, aliasResolver: resolveAliasToCharId });
    return imported;
  }

  function close() {
    if (!closed) {
      closed = true;
      db.close();
    }
  }

  return {
    dbPath,
    getClientMeta,
    searchEntities,
    listOperators,
    getOperatorBundle,
    getOperatorPrimitives,
    listAllOperatorPrimitives,
    getOperatorRecordsMap,
    resolveOperatorStatsCached,
    resolveAliasToCharId,
    getEnemy,
    getEnemyMechanicTags,
    listStages,
    getStageBundle,
    listCrisisSeasons,
    getRangeGrid,
    getAllRangeGrids,
    hydratePlaybookForSim,
    simulateWithDb,
    buildDefaultDemoPlaybook,
    generateDemoAccounts,
    close,
  };
}

module.exports = {
  openClientDb,
  resolveDbPath,
  normalizeMapData,
  normalizeCrisisRuneRow,
  DEFAULT_DEMO_STAGE_ID,
  PROFESSION_ZH,
};
