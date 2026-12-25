'use strict';
/**
 * Stage / crisis importers for raw Arknights game data.
 *
 * - parseLevelJson(raw, { levelId })  : raw `level_*.json` (gamedata/levels/...) -> normalized stage
 * - parseCrisisV2Table(raw)           : `crisis_v2_table.json` -> seasons, rune trees, mutex groups, scores
 * - createManualRuneSpec(spec)        : emergency day-1 hand-entered rune
 *
 * All parsers are tolerant: unknown shapes produce warnings, never crashes,
 * and the original fields are preserved where practical.
 */

const DEFAULT_MOVE_MULTIPLIER = 0.5;

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function toObj(raw, what) {
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw === 'string') {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    try { return JSON.parse(text); } catch (e) {
      const err = new Error(`${what} 不是有效 JSON：${e.message}`);
      err.code = 'INVALID_JSON';
      throw err;
    }
  }
  return raw;
}
function finiteOr(v, fallback) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}
/** Accept a map {id: entry} or an array of entries; yields [key, entry]. */
function entriesOf(container) {
  if (Array.isArray(container)) return container.map((e, i) => [isObj(e) ? (e.id || e.key || String(i)) : String(i), e]);
  if (isObj(container)) return Object.entries(container);
  return [];
}
function pick(obj, keys) {
  if (!isObj(obj)) return undefined;
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return undefined;
}

/** Normalize blackboard into [{ key, value, valueStr? }]; accepts array or plain map. */
function normalizeBlackboard(bb) {
  if (bb === undefined || bb === null) return [];
  if (Array.isArray(bb)) {
    return bb.filter(isObj).map((e) => {
      const out = { key: String(e.key != null ? e.key : e.k), value: e.value !== undefined ? e.value : (e.v !== undefined ? e.v : null) };
      if (e.valueStr !== undefined && e.valueStr !== null) out.valueStr = e.valueStr;
      return out;
    }).filter((e) => e.key && e.key !== 'undefined');
  }
  if (isObj(bb)) {
    return Object.keys(bb).map((k) => {
      const v = bb[k];
      return typeof v === 'string' && !Number.isFinite(Number(v)) ? { key: k, value: null, valueStr: v } : { key: k, value: finiteOr(v, v) };
    });
  }
  return [];
}

// ---------------------------------------------------------------------------
// level_*.json
// ---------------------------------------------------------------------------

const KNOWN_OPTION_KEYS = ['characterLimit', 'maxLifePoint', 'initialCost', 'maxCost', 'costIncreaseTime', 'moveMultiplier',
  'steeringEnabled', 'isTrainingLevel', 'isHardTrainingLevel', 'isPredefinedCardsSelectable', 'maxPlayTime', 'functionDisableMask', 'configBlackBoard'];

function parseOptions(rawOptions, warnings) {
  const src = isObj(rawOptions) ? rawOptions : {};
  if (!isObj(rawOptions)) warnings.push({ code: 'OPTIONS_MISSING', message: '关卡缺少 options，全部使用默认值' });
  const options = Object.assign({}, src);
  const mm = finiteOr(src.moveMultiplier, undefined);
  if (mm === undefined) {
    options.moveMultiplier = DEFAULT_MOVE_MULTIPLIER;
    warnings.push({ code: 'MOVE_MULTIPLIER_DEFAULTED', message: `options.moveMultiplier 缺失，按默认 ${DEFAULT_MOVE_MULTIPLIER} 处理` });
  } else {
    options.moveMultiplier = mm;
  }
  options.moveMultiplierSource = mm === undefined ? 'default' : 'level';
  for (const k of ['characterLimit', 'maxLifePoint', 'initialCost', 'maxCost', 'costIncreaseTime', 'maxPlayTime']) {
    if (src[k] === undefined || src[k] === null) { options[k] = null; continue; }
    const n = finiteOr(src[k], null);
    if (n === null) warnings.push({ code: 'OPTION_NOT_NUMBER', message: `options.${k} 不是数字：${JSON.stringify(src[k])}` });
    options[k] = n;
  }
  return options;
}

function parseMapData(md, warnings) {
  if (!isObj(md)) {
    warnings.push({ code: 'MAPDATA_MISSING', message: '关卡缺少 mapData' });
    return { width: 0, height: 0, tiles: [], map: [] };
  }
  const map = Array.isArray(md.map) ? md.map.map((row) => (Array.isArray(row) ? row.slice() : [])) : [];
  const height = finiteOr(md.height, map.length);
  const width = finiteOr(md.width, map.reduce((m, r) => Math.max(m, r.length), 0));
  if (map.some((r) => r.length !== width)) warnings.push({ code: 'MAP_RAGGED', message: 'mapData.map 行宽不一致' });
  const tiles = Array.isArray(md.tiles) ? md.tiles.map((t, i) => (isObj(t) ? Object.assign({ index: i }, t, {
    tileKey: t.tileKey != null ? t.tileKey : null,
    blackboard: t.blackboard ? normalizeBlackboard(t.blackboard) : null,
  }) : { index: i, tileKey: null })) : [];
  let maxIdx = -1;
  for (const r of map) for (const v of r) if (typeof v === 'number' && v > maxIdx) maxIdx = v;
  if (maxIdx >= tiles.length && map.length) warnings.push({ code: 'MAP_TILE_INDEX_OOB', message: `map 引用了 tiles[${maxIdx}]，但只有 ${tiles.length} 个 tile` });
  const out = { width, height, tiles, map };
  for (const k of ['blockEdges', 'tags', 'effects', 'layerRects']) if (md[k] !== undefined) out[k] = md[k];
  return out;
}

function parseRoutes(routes, warnings) {
  if (!Array.isArray(routes)) {
    warnings.push({ code: 'ROUTES_MISSING', message: '关卡缺少 routes' });
    return [];
  }
  return routes.map((r, index) => {
    if (!isObj(r)) return { index, empty: true };
    return Object.assign({ index }, r, {
      motionMode: r.motionMode != null ? r.motionMode : null,
      startPosition: r.startPosition || null,
      endPosition: r.endPosition || null,
      checkpoints: Array.isArray(r.checkpoints) ? r.checkpoints : [],
    });
  });
}

function parseWaves(waves, routeCount, knownEnemyIds, warnings) {
  if (!Array.isArray(waves)) {
    warnings.push({ code: 'WAVES_MISSING', message: '关卡缺少 waves' });
    return { waves: [], spawnActions: [] };
  }
  const spawnActions = [];
  const missingKeys = new Set();
  const outWaves = waves.map((w, waveIndex) => {
    const wave = isObj(w) ? w : {};
    const actions = [];
    const fragments = Array.isArray(wave.fragments) ? wave.fragments : [];
    fragments.forEach((f, fragmentIndex) => {
      const frag = isObj(f) ? f : {};
      const fragActions = Array.isArray(frag.actions) ? frag.actions : [];
      fragActions.forEach((a, actionIndex) => {
        if (!isObj(a)) return;
        const entry = Object.assign({}, a, {
          waveIndex, fragmentIndex, actionIndex,
          actionType: a.actionType != null ? a.actionType : null,
          key: a.key != null ? String(a.key) : '',
          count: finiteOr(a.count, 0),
          preDelay: finiteOr(a.preDelay, 0),
          interval: finiteOr(a.interval, 0),
          routeIndex: Number.isInteger(a.routeIndex) ? a.routeIndex : finiteOr(a.routeIndex, -1),
          fragmentPreDelay: finiteOr(frag.preDelay, 0),
          wavePreDelay: finiteOr(wave.preDelay, 0),
        });
        const isSpawn = entry.actionType === 0 || entry.actionType === 'SPAWN' || entry.actionType === null;
        if (isSpawn && entry.routeIndex >= 0 && entry.routeIndex >= routeCount && routeCount > 0) {
          warnings.push({ code: 'ROUTE_INDEX_OOB', message: `wave ${waveIndex} fragment ${fragmentIndex} action ${actionIndex} routeIndex ${entry.routeIndex} 超出 routes(${routeCount})` });
        }
        if (isSpawn && entry.key && knownEnemyIds.size && !knownEnemyIds.has(entry.key)) missingKeys.add(entry.key);
        actions.push(entry);
        spawnActions.push(entry);
      });
    });
    return {
      waveIndex,
      preDelay: finiteOr(wave.preDelay, 0),
      postDelay: finiteOr(wave.postDelay, 0),
      maxTimeWaitingForNextWave: finiteOr(wave.maxTimeWaitingForNextWave, -1),
      fragmentCount: fragments.length,
      actions,
    };
  });
  for (const k of missingKeys) warnings.push({ code: 'ENEMY_REF_MISSING', message: `waves 引用了未在 enemyDbRefs 中声明的敌人 ${k}` });
  return { waves: outWaves, spawnActions };
}

/**
 * Parse a raw Arknights level json.
 * @returns {{ levelId, mapData, options, routes, waves, spawnActions, enemyDbRefs, runes, warnings }}
 */
function parseLevelJson(raw, opts = {}) {
  const data = toObj(raw, 'level json');
  if (!isObj(data)) {
    const e = new Error('level json 必须是对象');
    e.code = 'INVALID_LEVEL';
    throw e;
  }
  const warnings = [];
  const levelId = opts.levelId || data.levelId || data.stageId || null;
  if (!levelId) warnings.push({ code: 'LEVEL_ID_MISSING', message: '未提供 levelId' });
  const options = parseOptions(data.options, warnings);
  const mapData = parseMapData(data.mapData, warnings);
  const routes = parseRoutes(data.routes, warnings);
  const enemyDbRefs = (Array.isArray(data.enemyDbRefs) ? data.enemyDbRefs : []).filter(isObj).map((r) => ({
    id: r.id != null ? String(r.id) : '',
    level: finiteOr(r.level, 0),
    useDb: r.useDb !== undefined ? !!r.useDb : true,
    overwrittenData: r.overwrittenData !== undefined ? r.overwrittenData : null,
  }));
  if (!Array.isArray(data.enemyDbRefs)) warnings.push({ code: 'ENEMY_REFS_MISSING', message: '关卡缺少 enemyDbRefs' });
  const known = new Set(enemyDbRefs.map((r) => r.id));
  if (Array.isArray(data.enemies)) for (const e of data.enemies) if (isObj(e) && e.key) known.add(String(e.key));
  const { waves, spawnActions } = parseWaves(data.waves, routes.length, known, warnings);
  const runes = (Array.isArray(data.runes) ? data.runes : []).filter(isObj).map((r) => Object.assign({}, r, {
    key: r.key != null ? String(r.key) : '',
    difficultyMask: r.difficultyMask != null ? r.difficultyMask : null,
    professionMask: r.professionMask != null ? r.professionMask : null,
    buildableMask: r.buildableMask != null ? r.buildableMask : null,
    blackboard: normalizeBlackboard(r.blackboard),
  }));
  const out = { levelId, mapData, options, routes, waves, spawnActions, enemyDbRefs, runes, warnings };
  for (const k of ['mapId', 'extraRoutes', 'branches', 'predefines', 'globalBuffs', 'tilesDisallowToLocate', 'excludeCharIdList', 'randomSeed']) {
    if (data[k] !== undefined) out[k] = data[k];
  }
  return out;
}

// ---------------------------------------------------------------------------
// crisis_v2_table.json
// ---------------------------------------------------------------------------

const RUNE_CONTAINER_KEYS = ['runeDataMap', 'runeData', 'runes', 'runeList', 'nodeDataMap', 'nodes', 'nodeList'];
const STAGE_CONTAINER_KEYS = ['mapDetailDataMap', 'runeTreeMap', 'runeTrees', 'stageRuneMap', 'stages', 'mapStageDataMap'];

function extractRune(rawKey, r, ctx) {
  if (!isObj(r)) return null;
  const packed = isObj(r.packedRune) ? r.packedRune : (isObj(r.rune) ? r.rune : r);
  const effects = Array.isArray(packed.runes) ? packed.runes : (Array.isArray(r.runes) ? r.runes : null);
  const firstEffect = effects && effects.find(isObj);
  const runeId = String(pick(r, ['runeId']) || pick(packed, ['id', 'runeId']) || pick(r, ['id', 'nodeId']) || rawKey);
  const key = pick(packed, ['key']) || pick(r, ['key']) || (firstEffect && firstEffect.key) || null;
  const scoreRaw = pick(r, ['score', 'points', 'point']);
  const score = finiteOr(scoreRaw !== undefined ? scoreRaw : pick(packed, ['points', 'score', 'point']), null);
  const mutex = pick(r, ['mutexGroupKey', 'mutualExclusionGroup', 'exclusiveGroupKey', 'exclusiveGroupId'])
    || pick(packed, ['mutexGroupKey', 'mutualExclusionGroup', 'exclusiveGroupKey']) || null;
  const bbSrc = pick(packed, ['blackboard', 'blackBoard']) || (firstEffect && firstEffect.blackboard) || pick(r, ['blackboard']);
  const description = pick(packed, ['description', 'desc']) || pick(r, ['description', 'desc']) || '';
  const out = {
    runeId,
    key: key == null ? null : String(key),
    score,
    mutexGroupKey: mutex == null || mutex === '' ? null : String(mutex),
    blackboard: normalizeBlackboard(bbSrc),
    description,
  };
  for (const k of ['nodeId', 'nodeType', 'runeIcon', 'slotPackId', 'prevNodeId', 'parentNodeId', 'dimension', 'level']) {
    if (r[k] !== undefined) out[k] = r[k];
  }
  if (effects) out.effects = effects.filter(isObj).map((e) => Object.assign({}, e, { blackboard: normalizeBlackboard(e.blackboard) }));
  if (!out.key) ctx.warnings.push({ code: 'RUNE_NO_KEY', message: `词条 ${runeId} 缺少 key` });
  if (out.score === null) ctx.warnings.push({ code: 'RUNE_NO_SCORE', message: `词条 ${runeId} 缺少分值` });
  return out;
}

function extractRunesFromStage(stageEntry, ctx) {
  if (Array.isArray(stageEntry)) return stageEntry.map((r, i) => extractRune(String(i), r, ctx)).filter(Boolean);
  if (!isObj(stageEntry)) return [];
  const byId = new Map();
  // runeData first, then node data enriches/merges (nodes often carry score/mutex and point to a runeId)
  for (const ck of RUNE_CONTAINER_KEYS) {
    const container = stageEntry[ck];
    if (!container) continue;
    for (const [k, r] of entriesOf(container)) {
      const rune = extractRune(k, r, { warnings: [] });
      if (!rune) continue;
      const prev = byId.get(rune.runeId);
      if (!prev) byId.set(rune.runeId, rune);
      else {
        for (const f of Object.keys(rune)) {
          const empty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
          if (empty(prev[f]) && !empty(rune[f])) prev[f] = rune[f];
        }
      }
    }
  }
  for (const r of byId.values()) {
    if (!r.key) ctx.warnings.push({ code: 'RUNE_NO_KEY', message: `词条 ${r.runeId} 缺少 key` });
    if (r.score === null) ctx.warnings.push({ code: 'RUNE_NO_SCORE', message: `词条 ${r.runeId} 缺少分值` });
  }
  return [...byId.values()];
}

function looksLikeRuneStage(v) {
  return isObj(v) && RUNE_CONTAINER_KEYS.some((k) => v[k] && (Array.isArray(v[k]) ? v[k].length : Object.keys(v[k]).length));
}

/**
 * Parse crisis_v2_table.json (tolerant of shape variations).
 * @returns {{ seasons, runeTrees, mutexGroups, scores, warnings }}
 */
function parseCrisisV2Table(raw) {
  const data = toObj(raw, 'crisis_v2_table');
  if (!isObj(data)) {
    const e = new Error('crisis_v2_table 必须是对象');
    e.code = 'INVALID_CRISIS_TABLE';
    throw e;
  }
  const warnings = [];
  const ctx = { warnings };
  const seasonsSrc = data.seasonInfoDataMap || data.seasonInfoMap || data.seasonInfo || data.seasons || data.seasonDataMap || {};
  const seasons = [];
  const runeTrees = [];
  const seenTree = new Set();

  function addTree(seasonId, stageId, entry) {
    const id = `${seasonId || ''}|${stageId}`;
    if (seenTree.has(id)) return;
    const runes = extractRunesFromStage(entry, ctx);
    if (!runes.length) return;
    seenTree.add(id);
    const tree = { seasonId: seasonId || null, stageId: String(stageId), runes };
    if (isObj(entry)) for (const k of ['mapId', 'stageName', 'name', 'bagIdList']) if (entry[k] !== undefined) tree[k] = entry[k];
    runeTrees.push(tree);
  }
  function scanStageContainers(holder, seasonId) {
    if (!isObj(holder)) return;
    for (const sk of STAGE_CONTAINER_KEYS) {
      for (const [stageKey, entry] of entriesOf(holder[sk])) {
        const stageId = (isObj(entry) && entry.stageId) || (Array.isArray(holder[sk]) && isObj(entry) && entry.mapId) || stageKey;
        const sid = seasonId || (isObj(entry) && entry.seasonId) || null;
        if (looksLikeRuneStage(entry) || Array.isArray(entry)) addTree(sid, stageId, entry);
      }
    }
  }

  for (const [sKey, s] of entriesOf(seasonsSrc)) {
    if (!isObj(s)) continue;
    const seasonId = String(s.seasonId || s.id || sKey);
    const season = { seasonId, name: s.name || s.seasonName || s.title || '' };
    for (const k of ['startTs', 'endTs', 'medalGroupId', 'medalId', 'themeColor1', 'themeColor2', 'themeColor3', 'seasonBgm', 'crisisV2SeasonCode', 'permBgm', 'tempBgm']) {
      if (s[k] !== undefined) season[k] = s[k];
    }
    const stageMap = s.mapStageDataMap || s.stageDataMap;
    if (isObj(stageMap) || Array.isArray(stageMap)) season.stageIds = entriesOf(stageMap).map(([k, v]) => String((isObj(v) && v.stageId) || k));
    seasons.push(season);
    scanStageContainers(s, seasonId);
  }
  scanStageContainers(data, null);
  // Fallback: unknown wrapper — look one level deeper for maps of rune stages.
  if (!runeTrees.length) {
    for (const [k, v] of Object.entries(data)) {
      if (!isObj(v)) continue;
      if (looksLikeRuneStage(v)) { addTree(null, k, v); continue; }
      for (const [k2, v2] of Object.entries(v)) if (looksLikeRuneStage(v2)) addTree(null, (v2.stageId || v2.mapId || k2), v2);
    }
  }
  // Attach orphan trees to a season when only one season exists.
  for (const t of runeTrees) {
    if (t.seasonId) continue;
    const owner = seasons.find((s) => Array.isArray(s.stageIds) && s.stageIds.includes(t.stageId));
    if (owner) t.seasonId = owner.seasonId;
    else if (seasons.length === 1) t.seasonId = seasons[0].seasonId;
  }
  if (!seasons.length) warnings.push({ code: 'NO_SEASONS', message: '未找到赛季信息（seasonInfoDataMap）' });
  if (!runeTrees.length) warnings.push({ code: 'NO_RUNE_TREES', message: '未找到任何词条树' });

  const mutexGroups = {};
  const byRune = {};
  const byStage = {};
  for (const t of runeTrees) {
    let total = 0;
    const free = [];
    const groupMax = {};
    for (const r of t.runes) {
      const sc = r.score || 0;
      total += sc;
      byRune[r.runeId] = r.score;
      if (r.mutexGroupKey) {
        (mutexGroups[r.mutexGroupKey] = mutexGroups[r.mutexGroupKey] || []);
        if (!mutexGroups[r.mutexGroupKey].includes(r.runeId)) mutexGroups[r.mutexGroupKey].push(r.runeId);
        groupMax[r.mutexGroupKey] = Math.max(groupMax[r.mutexGroupKey] || 0, sc);
      } else free.push(sc);
    }
    const maxSelectableScore = free.reduce((a, b) => a + b, 0) + Object.values(groupMax).reduce((a, b) => a + b, 0);
    byStage[t.stageId] = { seasonId: t.seasonId, runeCount: t.runes.length, totalScore: total, maxSelectableScore };
  }
  return { seasons, runeTrees, mutexGroups, scores: { byRune, byStage }, warnings };
}

// ---------------------------------------------------------------------------
// Manual rune entry (day-1 emergency)
// ---------------------------------------------------------------------------

const RUNE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.\-]*$/;

function createManualRuneSpec(spec = {}) {
  const errors = [];
  const s = isObj(spec) ? spec : {};
  const key = typeof s.key === 'string' ? s.key.trim() : '';
  if (!key) errors.push({ code: 'RUNE_KEY_REQUIRED', path: 'key', message: '词条 key 必填' });
  else if (!RUNE_KEY_RE.test(key)) errors.push({ code: 'RUNE_KEY_INVALID', path: 'key', message: `词条 key "${key}" 只能包含字母、数字、_ . -，且不能以数字开头` });
  const score = typeof s.score === 'string' && s.score.trim() !== '' ? Number(s.score) : s.score;
  if (!Number.isInteger(score) || score < 0 || score > 100) errors.push({ code: 'RUNE_SCORE_INVALID', path: 'score', message: '分值必须是 0–100 的整数' });
  let runeId = typeof s.runeId === 'string' ? s.runeId.trim() : (s.runeId != null ? String(s.runeId) : '');
  if (runeId && !/^[\w.\-#]+$/.test(runeId)) errors.push({ code: 'RUNE_ID_INVALID', path: 'runeId', message: `runeId "${runeId}" 含非法字符` });
  if (s.blackboard !== undefined && s.blackboard !== null && !Array.isArray(s.blackboard) && !isObj(s.blackboard)) {
    errors.push({ code: 'RUNE_BLACKBOARD_INVALID', path: 'blackboard', message: 'blackboard 必须是数组或对象' });
  }
  const blackboard = normalizeBlackboard(s.blackboard);
  for (const e of blackboard) {
    if (e.value !== null && (typeof e.value !== 'number' || !Number.isFinite(e.value)) && e.valueStr === undefined) {
      errors.push({ code: 'RUNE_BLACKBOARD_INVALID', path: `blackboard.${e.key}`, message: `blackboard.${e.key} 的值必须是数字` });
    }
  }
  if (errors.length) {
    const e = new Error(`手工词条无效：${errors.map((x) => x.message).join('；')}`);
    e.code = 'INVALID_RUNE_SPEC';
    e.errors = errors;
    throw e;
  }
  if (!runeId) runeId = `manual_${key}_${score}`;
  const mutex = typeof s.mutexGroupKey === 'string' ? s.mutexGroupKey.trim() : (s.mutexGroupKey != null ? String(s.mutexGroupKey) : '');
  return {
    runeId,
    key,
    score,
    mutexGroupKey: mutex || null,
    blackboard,
    description: typeof s.description === 'string' ? s.description : '',
    source: 'manual',
    createdAt: new Date().toISOString(),
  };
}

module.exports = {
  DEFAULT_MOVE_MULTIPLIER,
  KNOWN_OPTION_KEYS,
  normalizeBlackboard,
  parseLevelJson,
  parseCrisisV2Table,
  createManualRuneSpec,
};
