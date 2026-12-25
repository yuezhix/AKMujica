'use strict';
/**
 * Crisis-contract rune ("词条") operator dispatcher.
 *
 * Dispatches STRICTLY by `rune.key`. `*_mul` keys are multiplicative chains
 * (value 1.0 = unchanged, 1.2 = x1.2, multiple runes multiply), NEVER `1 + sum`.
 * Attribute result = (base + sum(add)) * product(mul).
 */

const {
  roundHalfToEven, professionBit, parseProfessionMask, parseBuildableMask, positionBit, PROFESSION
} = require('./constants');

/** Normalize rune blackboard (array or object) into { key: { value, valueStr } }. */
function bbEntries(bb) {
  const out = [];
  if (!bb) return out;
  if (Array.isArray(bb)) {
    for (const it of bb) if (it && it.key != null) out.push({ key: String(it.key), value: it.value == null ? 0 : Number(it.value), valueStr: it.valueStr == null ? null : String(it.valueStr) });
  } else if (typeof bb === 'object') {
    for (const [k, v] of Object.entries(bb)) {
      if (v && typeof v === 'object') out.push({ key: k, value: v.value == null ? 0 : Number(v.value), valueStr: v.valueStr == null ? null : String(v.valueStr) });
      else if (typeof v === 'string' && !Number.isFinite(Number(v))) out.push({ key: k, value: 0, valueStr: v });
      else out.push({ key: k, value: Number(v), valueStr: null });
    }
  }
  return out;
}

function snakeToCamel(k) {
  return String(k).replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

const ATTR_KEY_MAP = {
  max_hp: 'maxHp', hp: 'maxHp', atk: 'atk', def: 'def', magic_resistance: 'magicResistance', res: 'magicResistance',
  move_speed: 'moveSpeed', attack_speed: 'attackSpeed', base_attack_time: 'baseAttackTime', mass_level: 'massLevel',
  ep_damage_resistance: 'epDamageResistance', ep_resistance: 'epResistance', hp_recovery_per_sec: 'hpRecoveryPerSec',
  block_cnt: 'blockCnt', respawn_time: 'respawnTime', cost: 'cost', sp_recovery_per_sec: 'spRecoveryPerSec',
  taunt_level: 'tauntLevel'
};
function attrKey(k) { return ATTR_KEY_MAP[k] || snakeToCamel(k); }

const FILTER_KEYS = new Set(['enemy', 'enemies', 'enemy_level_type', 'char', 'chars', 'skill', 'talent']);

const ABNORMAL_IMMUNITY_MAP = {
  stun: 'stun', stun_immune: 'stun',
  frozen: 'frozen', frozen_immune: 'frozen', cold: 'frozen', cold_immune: 'frozen',
  sleep: 'sleep', sleeping: 'sleep', sleep_immune: 'sleep',
  attract: 'attract', attracted: 'attract', attracted_immune: 'attract',
  sluggish: 'sluggish', sluggish_immune: 'sluggish',
  root: 'root', unmovable: 'root', unmovable_immune: 'root', ground_bound: 'root',
  silence: 'silence', silence_immune: 'silence',
  levitate: 'levitate', levitate_immune: 'levitate',
  feared: 'tremble', feared_immune: 'tremble', tremble: 'tremble',
  palsy: 'palsy', palsy_immune: 'palsy',
  teleport: 'teleport', teleport_immune: 'teleport',
};

/** Unwrap crisis_v2 packed runes (`packedRune.runes` / `runes`) alongside plain level runes. */
function flattenRunes(activeRunes) {
  const list = Array.isArray(activeRunes) ? activeRunes : [];
  const out = [];
  for (const r of list) {
    if (!r) continue;
    if (r.packedRune && Array.isArray(r.packedRune.runes)) { for (const sub of r.packedRune.runes) if (sub) out.push(sub); }
    else if (Array.isArray(r.runes) && !r.key) { for (const sub of r.runes) if (sub) out.push(sub); }
    else out.push(r);
  }
  return out;
}

/** Pipe-delimited enemy whitelist (`enemy_1|enemy_2`); missing / 'any' / '' => all. */
function enemyWhitelist(entries, rune) {
  const sel = rune && rune.selector;
  if (sel && Array.isArray(sel.enemyIdFilter) && sel.enemyIdFilter.length) return new Set(sel.enemyIdFilter);
  const e = entries.find((x) => x.key === 'enemy' || x.key === 'enemies');
  if (!e) return null;
  const s = (e.valueStr == null ? '' : e.valueStr).trim();
  if (!s || s.toLowerCase() === 'any' || s.toLowerCase() === 'all') return null;
  return new Set(s.split('|').map((x) => x.trim()).filter(Boolean));
}

function enemyIdOf(enemy) {
  return enemy.enemyId || enemy.enemy_id || enemy.key || enemy.id;
}

function runeMatchesEnemy(rune, enemy, entries) {
  const ent = entries || bbEntries(rune.blackboard);
  const sel = rune && rune.selector;
  if (sel && Array.isArray(sel.enemyIdExcludeFilter) && sel.enemyIdExcludeFilter.includes(enemyIdOf(enemy))) return false;
  const wl = enemyWhitelist(ent, rune);
  if (wl) {
    const id = enemyIdOf(enemy);
    if (!wl.has(id) && !(enemy.enemyId && wl.has(enemy.enemyId))) return false;
  }
  const lvEntry = ent.find((x) => x.key === 'enemy_level_type');
  const lvFilter = (lvEntry && lvEntry.valueStr) || (sel && sel.enemyLevelType);
  if (lvFilter && !/^(all|any|none)$/i.test(String(lvFilter))) {
    const allowed = new Set(String(lvFilter).toUpperCase().split('|').map((s) => s.trim()).filter(Boolean));
    const elv = String(enemy.level || enemy.enemyLevel || enemy.enemy_level || 'NORMAL').toUpperCase();
    if (allowed.size && !allowed.has(elv)) return false;
  }
  return true;
}

/** Operator filter: professionMask (incl. TOKEN = 512) and buildableMask (MELEE/RANGED). */
function runeMatchesOperator(rune, op) {
  const sel = rune && rune.selector;
  const rawPmask = rune.professionMask != null ? rune.professionMask : (sel && sel.professionMask);
  const pmask = parseProfessionMask(rawPmask);
  const prof = String(op.profession || '').toUpperCase();
  const bit = (op.isToken || prof === 'TOKEN') ? PROFESSION.TOKEN : professionBit(prof);
  if (bit && (pmask & bit) === 0) return false;
  const rawBmask = rune.buildableMask != null ? rune.buildableMask : (sel && sel.buildableMask);
  const bmask = parseBuildableMask(rawBmask);
  const pbit = positionBit(op.position);
  if (pbit && (bmask & pbit) === 0) return false;
  if (sel && Array.isArray(sel.charIdFilter) && sel.charIdFilter.length && !sel.charIdFilter.includes(op.charId)) return false;
  if (sel && Array.isArray(sel.charIdExcludeFilter) && sel.charIdExcludeFilter.includes(op.charId)) return false;
  const entries = bbEntries(rune.blackboard);
  const charFilter = entries.find((x) => x.key === 'char' || x.key === 'chars');
  if (charFilter && charFilter.valueStr && !/^(any|all)$/i.test(charFilter.valueStr)) {
    const set = new Set(charFilter.valueStr.split('|').map((s) => s.trim()));
    if (!set.has(op.charId)) return false;
  }
  return true;
}

function getPath(obj, path) {
  if (obj == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, path)) return obj[path];
  const parts = path.split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object' || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}
function setPath(obj, path, value) {
  if (Object.prototype.hasOwnProperty.call(obj, path)) { obj[path] = value; return; }
  const parts = path.split('.');
  if (parts.length === 1) { obj[path] = value; return; }
  // Nested only if the parent object already exists; otherwise keep flat dotted key.
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') { obj[path] = value; return; }
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}
function deepClone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

/** Scale every matching blackboard key; a bare key also matches `<Talent>.<key>` flat entries. */
function scaleBlackboard(target, key, factor) {
  let hit = false;
  if (getPath(target, key) !== undefined && typeof getPath(target, key) === 'number') {
    setPath(target, key, getPath(target, key) * factor); hit = true;
  } else if (!key.includes('.')) {
    for (const k of Object.keys(target)) {
      if (k.endsWith('.' + key) && typeof target[k] === 'number') { target[k] *= factor; hit = true; }
      else if (target[k] && typeof target[k] === 'object' && typeof target[k][key] === 'number') { target[k][key] *= factor; hit = true; }
    }
  }
  return hit;
}

// ---------------------------------------------------------------------------
// Enemy
// ---------------------------------------------------------------------------
/**
 * Apply runes to one enemy definition. Returns a NEW enemy object:
 * { ...enemy, attributes, talentBlackboard, skillBlackboard, appliedRunes }
 */
function applyRunesToEnemy(enemy, activeRunes) {
  const runes = flattenRunes(activeRunes);
  const base = enemy.attributes ? Object.assign({}, enemy.attributes) : {};
  const adds = {}, muls = {}, addMuls = {};
  const immunities = Object.assign({}, enemy.immunities || {});
  const talentBlackboard = deepClone(enemy.talentBlackboard || {}) || {};
  const skillBlackboard = deepClone(enemy.skillBlackboard || {}) || {};
  let physReduce = 0, physAmp = 1;
  let artsReduce = 0, artsAmp = 1;
  let rangeRadiusMul = 1;
  const applied = [];
  for (const rune of runes) {
    if (!rune || !rune.key) continue;
    const entries = bbEntries(rune.blackboard);
    if (!runeMatchesEnemy(rune, enemy, entries)) continue;
    const key = rune.key;
    if (key === 'enemy_attribute_mul') {
      for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; const k = attrKey(e.key); muls[k] = (muls[k] == null ? 1 : muls[k]) * e.value; }
      applied.push(key);
    } else if (key === 'enemy_attribute_additive_mul') {
      for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; const k = attrKey(e.key); addMuls[k] = (addMuls[k] || 0) + e.value; }
      applied.push(key);
    } else if (key === 'enemy_attribute_add') {
      for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; const k = attrKey(e.key); adds[k] = (adds[k] || 0) + e.value; }
      applied.push(key);
    } else if (key === 'enemy_dmg_taken_mul') {
      // Crisis Contract 硬化/干扰:同类效果叠加 (-25% + -35% = -60% => x0.40)
      for (const e of entries) {
        if (FILTER_KEYS.has(e.key)) continue;
        const ek = String(e.key || '').toLowerCase();
        if (ek === 'physical' || ek === 'phys') {
          if (e.value > 0 && e.value < 1) physReduce += (1 - e.value);
          else if (e.value >= 1) physAmp *= e.value;
        } else if (ek === 'arts' || ek === 'magic' || ek === 'magical') {
          if (e.value > 0 && e.value < 1) artsReduce += (1 - e.value);
          else if (e.value >= 1) artsAmp *= e.value;
        }
      }
      applied.push(key);
    } else if (key === 'enemy_abnormal_immune' || key === 'enemy_immunity_add') {
      for (const e of entries) {
        if (FILTER_KEYS.has(e.key)) continue;
        const mapped = ABNORMAL_IMMUNITY_MAP[String(e.key || '').toLowerCase()];
        if (mapped && e.value > 0) {
          immunities[mapped] = true;
          immunities[mapped + 'Immune'] = true;
        }
      }
      applied.push(key);
    } else if (key === 'enemy_attackradius_mul') {
      const v = firstNumeric(entries, ['scale', 'value']);
      if (v != null && v > 0) rangeRadiusMul *= v;
      applied.push(key);
    } else if (key === 'enemy_talent_blackb_mul') {
      for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; scaleBlackboard(talentBlackboard, e.key, e.value); }
      applied.push(key);
    } else if (key === 'enemy_talent_blackb_add') {
      for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; const cur = getPath(talentBlackboard, e.key); setPath(talentBlackboard, e.key, (typeof cur === 'number' ? cur : 0) + e.value); }
      applied.push(key);
    } else if (key === 'ebuff_talent_blackb' || key === 'enemy_talent_blackb_override') {
      for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; setPath(talentBlackboard, e.key, e.valueStr != null && e.value === 0 ? e.valueStr : e.value); }
      applied.push(key);
    } else if (key === 'enemy_skill_blackb_mul') {
      for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; if (!scaleBlackboard(skillBlackboard, e.key, e.value)) skillBlackboard[e.key + '@mul'] = (skillBlackboard[e.key + '@mul'] || 1) * e.value; }
      applied.push(key);
    }
  }
  const attributes = Object.assign({}, base);
  const keys = new Set([...Object.keys(adds), ...Object.keys(muls), ...Object.keys(addMuls)]);
  for (const k of keys) {
    const b0 = Number(base[k] || 0);
    attributes[k] = (b0 + (adds[k] || 0)) * (1 + (addMuls[k] || 0)) * (muls[k] == null ? 1 : muls[k]);
  }
  if (physReduce > 0 || physAmp !== 1) {
    const baseMul = attributes.physicalDmgTakenMul != null ? Number(attributes.physicalDmgTakenMul) : 1;
    attributes.physicalDmgTakenMul = baseMul * Math.max(0.05, 1 - Math.min(0.95, physReduce)) * physAmp;
  }
  if (artsReduce > 0 || artsAmp !== 1) {
    const baseMul = attributes.artsDmgTakenMul != null ? Number(attributes.artsDmgTakenMul) : 1;
    attributes.artsDmgTakenMul = baseMul * Math.max(0.05, 1 - Math.min(0.95, artsReduce)) * artsAmp;
  }
  if (rangeRadiusMul !== 1 && attributes.rangeRadius != null) {
    attributes.rangeRadius = Number(attributes.rangeRadius) * rangeRadiusMul;
  }
  return Object.assign({}, enemy, { attributes, immunities, talentBlackboard, skillBlackboard, appliedRunes: applied });
}

// ---------------------------------------------------------------------------
// Operator
// ---------------------------------------------------------------------------
/** Redeploy escalation: 1st = base, 2nd = floor(base * 1.5), 3rd+ = base * 2. deployCount = previous deploys. */
function computeRedeployCost(baseCost, deployCount) {
  const b = Math.max(0, Number(baseCost) || 0);
  const n = Math.max(0, Math.trunc(Number(deployCount) || 0));
  if (n === 0) return b;
  if (n === 1) return Math.floor(b * 1.5);
  return b * 2;
}

function firstNumeric(entries, preferred) {
  for (const p of preferred) { const e = entries.find((x) => x.key === p); if (e) return e.value; }
  const e = entries.find((x) => !FILTER_KEYS.has(x.key));
  return e ? e.value : null;
}

/**
 * Apply runes to a ResolvedOperatorStats. Strict DP order:
 *   costAfterPot -> + char_cost_add -> * char_cost_mul (banker's rounding) -> redeploy multiplier.
 * Returns a NEW object with `cost` = deploy cost for `deployCount`, plus `baseDeployCost`.
 */
function applyRunesToOperator(resolvedOp, activeRunes, deployCount) {
  const runes = flattenRunes(activeRunes);
  const op = Object.assign({}, resolvedOp);
  const costAfterPot = Number(resolvedOp.costAfterPot != null ? resolvedOp.costAfterPot : resolvedOp.cost) || 0;
  const adds = {}, muls = {};
  let costAdd = 0, costMul = 1, respawnMul = 1;
  const applied = [];
  for (const rune of runes) {
    if (!rune || !rune.key) continue;
    if (!rune.key.startsWith('char_')) continue;
    if (!runeMatchesOperator(rune, op)) continue;
    const entries = bbEntries(rune.blackboard);
    switch (rune.key) {
      case 'char_attribute_mul':
        for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; const k = attrKey(e.key); muls[k] = (muls[k] == null ? 1 : muls[k]) * e.value; }
        applied.push(rune.key); break;
      case 'char_attribute_add':
        for (const e of entries) { if (FILTER_KEYS.has(e.key)) continue; const k = attrKey(e.key); adds[k] = (adds[k] || 0) + e.value; }
        applied.push(rune.key); break;
      case 'char_respawntime_mul': {
        const v = firstNumeric(entries, ['respawn_time', 'value', 'scale']);
        if (v != null) respawnMul *= v;
        applied.push(rune.key); break;
      }
      case 'char_respawntime_add': {
        const v = firstNumeric(entries, ['respawn_time', 'value']);
        if (v != null) adds.respawnTime = (adds.respawnTime || 0) + v;
        applied.push(rune.key); break;
      }
      case 'char_cost_add': {
        const v = firstNumeric(entries, ['cost', 'value']);
        if (v != null) costAdd += v;
        applied.push(rune.key); break;
      }
      case 'char_cost_mul': {
        const v = firstNumeric(entries, ['cost', 'value', 'scale']);
        if (v != null) costMul *= v;
        applied.push(rune.key); break;
      }
      default: break;
    }
  }
  for (const k of new Set([...Object.keys(adds), ...Object.keys(muls)])) {
    if (k === 'cost') continue;
    op[k] = (Number(resolvedOp[k] || 0) + (adds[k] || 0)) * (muls[k] == null ? 1 : muls[k]);
  }
  if (adds.cost) costAdd += adds.cost;
  if (muls.cost != null) costMul *= muls.cost;
  op.respawnTime = Number(op.respawnTime || 0) * respawnMul;
  const baseDeployCost = Math.max(0, roundHalfToEven((costAfterPot + costAdd) * costMul));
  op.costAfterPot = costAfterPot;
  op.baseDeployCost = baseDeployCost;
  op.deployCount = Math.max(0, Math.trunc(Number(deployCount) || 0));
  op.cost = computeRedeployCost(baseDeployCost, op.deployCount);
  op.appliedRunes = applied;
  return op;
}

// ---------------------------------------------------------------------------
// Stage
// ---------------------------------------------------------------------------
function parseTileList(entries) {
  const tiles = [];
  const xs = entries.find((e) => e.key === 'x' || e.key === 'col');
  const ys = entries.find((e) => e.key === 'y' || e.key === 'row');
  if (xs && ys) tiles.push([xs.value, ys.value]);
  for (const e of entries) {
    if (!e.valueStr) continue;
    // Arknights `global_forbid_location` blackboard `location` strings use `(row,col)|(row,col)`!
    const isArknightsRowCol = e.key === 'location' || /\(\s*-?\d+\s*,\s*-?\d+\s*\)/.test(e.valueStr);
    const re = /(-?\d+)\s*[,_:]\s*(-?\d+)/g;
    let m;
    while ((m = re.exec(e.valueStr))) {
      const a = Number(m[1]), b = Number(m[2]);
      tiles.push(isArknightsRowCol ? [b, a] : [a, b]);
    }
  }
  return tiles;
}

/**
 * Apply stage-level runes. Returns a NEW stage with normalized:
 *   moveMultiplier (default 0.5), initialCost, maxCost, dpMilliPerSec, forbiddenTiles.
 */
function applyRunesToStage(stage, activeRunes) {
  const s = stage || {};
  const runes = flattenRunes(Array.isArray(activeRunes) ? activeRunes : (Array.isArray(s.runes) ? s.runes : []));
  const options = Object.assign({}, s.options || {});
  const moveMultiplier = s.moveMultiplier != null ? Number(s.moveMultiplier) : (options.moveMultiplier != null ? Number(options.moveMultiplier) : 0.5);
  const costIncreaseTime = Number(options.costIncreaseTime || 1) || 1;
  let dpMilliPerSec = s.dpMilliPerSec != null ? Number(s.dpMilliPerSec) : roundHalfToEven(1000 / costIncreaseTime);
  let maxCost = Number(s.maxCost != null ? s.maxCost : (options.maxCost != null ? options.maxCost : 99));
  let initialCost = Number(s.initialCost != null ? s.initialCost : (options.initialCost != null ? options.initialCost : 10));
  const forbiddenTiles = (s.forbiddenTiles || []).map((t) => [t[0], t[1]]);
  let recoveryMul = 1;
  let deployExtraCost = Number(s.deployExtraCost || 0) || 0;
  let squadLimit = s.squadLimit != null ? Number(s.squadLimit) : null;
  let deployLimit = s.deployLimit != null ? Number(s.deployLimit) : null;
  let inkTileSpMul = s.inkTileSpMul != null ? Number(s.inkTileSpMul) : 1;
  let inkTilePrintStunSec = Number(s.inkTilePrintStunSec || 0) || 0;
  let pioneerBleedDps = Number(s.pioneerBleedDps || 0) || 0;
  let bingSummonBonus = Number(s.bingSummonBonus || 0) || 0;
  const enabledHiddenGroups = new Set(Array.isArray(s.enabledHiddenGroups) ? s.enabledHiddenGroups : []);
  const applied = [], unhandled = [];
  for (const rune of runes) {
    if (!rune || !rune.key) continue;
    const entries = bbEntries(rune.blackboard);
    switch (rune.key) {
      case 'global_forbid_location':
        for (const t of parseTileList(entries)) forbiddenTiles.push(t);
        applied.push(rune.key); break;
      case 'cbuff_max_cost': {
        const set = entries.find((e) => e.key === 'set' || e.key === 'max_cost_set');
        const v = firstNumeric(entries, ['value', 'max_cost', 'cost']);
        if (set) maxCost = set.value; else if (v != null) maxCost += v;
        applied.push(rune.key); break;
      }
      case 'global_cost_recovery_mul': {
        const v = firstNumeric(entries, ['scale', 'value', 'cost_recovery']);
        if (v != null) recoveryMul *= v;
        applied.push(rune.key); break;
      }
      case 'global_initial_cost_add': {
        const v = firstNumeric(entries, ['value', 'cost']);
        if (v != null) initialCost += v;
        applied.push(rune.key); break;
      }
      case 'env_deploy_extra_cost': {
        const v = firstNumeric(entries, ['value', 'cost']);
        if (v != null && v > 0) deployExtraCost += v;
        applied.push(rune.key); break;
      }
      case 'global_squad_num':
      case 'global_squad_num_limit': {
        const v = firstNumeric(entries, ['value']);
        if (v != null && v > 0) squadLimit = squadLimit == null ? v : Math.min(squadLimit, v);
        applied.push(rune.key); break;
      }
      case 'global_pchar_num': {
        const v = firstNumeric(entries, ['value']);
        if (v != null && v > 0) deployLimit = deployLimit == null ? v : Math.min(deployLimit, v);
        applied.push(rune.key); break;
      }
      case 'global_lifepoint': {
        applied.push(rune.key); break;
      }
      case 'level_hidden_group_enable': {
        const ke = entries.find((e) => e.key === 'key' && e.valueStr);
        if (ke) enabledHiddenGroups.add(ke.valueStr.trim());
        applied.push(rune.key); break;
      }
      case 'env_gbuff_new_with_verify': {
        for (const e of entries) {
          if (e.key === 'sp_mul' && e.value > 0) inkTileSpMul *= e.value;
          else if (e.key === 'stun_sec' && e.value > 0) inkTilePrintStunSec = Math.max(inkTilePrintStunSec, e.value);
          else if (e.key === 'pioneer_bleed' && e.value > 0) pioneerBleedDps += e.value;
          else if (e.key === 'camp_tile_summon_cnt' && e.value > 0) bingSummonBonus += e.value;
        }
        applied.push(rune.key); break;
      }
      default:
        if (!/^(enemy_|char_|ebuff_)/.test(rune.key)) unhandled.push(rune.key);
    }
  }
  dpMilliPerSec = Math.max(0, roundHalfToEven(dpMilliPerSec * recoveryMul));
  maxCost = Math.max(0, Math.round(maxCost));
  initialCost = Math.max(0, Math.min(maxCost, Math.round(initialCost)));
  return Object.assign({}, s, {
    options: Object.assign(options, { moveMultiplier }),
    moveMultiplier,
    dpMilliPerSec,
    maxCost,
    initialCost,
    forbiddenTiles,
    deployExtraCost,
    squadLimit,
    deployLimit,
    inkTileSpMul,
    inkTilePrintStunSec,
    pioneerBleedDps,
    bingSummonBonus,
    enabledHiddenGroups: Array.from(enabledHiddenGroups),
    runes,
    appliedRunes: applied,
    unhandledRunes: unhandled
  });
}

module.exports = {
  applyRunesToStage,
  applyRunesToOperator,
  applyRunesToEnemy,
  computeRedeployCost,
  runeMatchesOperator,
  runeMatchesEnemy,
  bbEntries
};
