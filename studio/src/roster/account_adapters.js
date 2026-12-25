'use strict';
/**
 * Account adapters: normalize Skland (森空岛) and MAA operator-box JSON into
 * the single internal account shape used by the roster matcher.
 *
 * Internal invariant: `potential` is ALWAYS 1..6.
 *   - Skland `potentialRank` 0..5  -> potential = potentialRank + 1
 *   - MAA    `potential`     1..6  -> unchanged (validated, never shifted)
 *
 * Zero external dependencies. Raw account UIDs are never stored: they are
 * hashed into an opaque `accountId`.
 */

const crypto = require('crypto');

const SOURCE_FORMATS = Object.freeze({ SKLAND: 'skland', MAA: 'maa', NORMALIZED: 'normalized' });

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
function toInt(v) {
  if (isInt(v)) return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  return null;
}
function clampInt(v, lo, hi, fallback) {
  const n = toInt(v);
  if (n === null) return fallback;
  return Math.min(hi, Math.max(lo, n));
}
function hashId(prefix, raw) {
  return prefix + crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 12);
}

class AdapterError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    Object.assign(this, extra || {});
  }
}

// ---------------------------------------------------------------------------
// Format detection
// ---------------------------------------------------------------------------

function looksLikeSklandChar(e) {
  return isObj(e) && ('potentialRank' in e || 'evolvePhase' in e || 'mainSkillLvl' in e || 'favorPercent' in e);
}
function looksLikeMaaOper(e) {
  return isObj(e) && ('own' in e || ('elite' in e && 'potential' in e) || ('rarity' in e && 'potential' in e && 'id' in e));
}
function looksLikeNormalizedAccount(a) {
  return isObj(a) && isObj(a.operators) && typeof a.sourceFormat === 'string' && Object.values(a.operators).every((o) => isObj(o) && 'potential' in o);
}

/** Return the char array plus the account-level envelope for one account payload. */
function unwrapAccountPayload(payload) {
  if (Array.isArray(payload)) return { envelope: {}, chars: payload };
  if (!isObj(payload)) return null;
  if (isObj(payload.data) && (Array.isArray(payload.data.chars) || isObj(payload.data.chars))) {
    return { envelope: Object.assign({}, payload, payload.data), chars: payload.data.chars };
  }
  if (Array.isArray(payload.data) && payload.data.length && (looksLikeMaaOper(payload.data[0]) || looksLikeSklandChar(payload.data[0]))) {
    return { envelope: payload, chars: payload.data };
  }
  for (const key of ['chars', 'operators', 'opers', 'characters']) {
    if (Array.isArray(payload[key]) || (isObj(payload[key]) && key !== 'operators')) return { envelope: payload, chars: payload[key] };
  }
  return null;
}

/** Detect the format of one account payload: 'skland' | 'maa' | 'normalized' | null. */
function detectFormat(payload) {
  if (looksLikeNormalizedAccount(payload)) return SOURCE_FORMATS.NORMALIZED;
  const un = unwrapAccountPayload(payload);
  if (!un) return null;
  const list = Array.isArray(un.chars) ? un.chars : Object.values(un.chars || {});
  let skl = 0; let maa = 0;
  for (const e of list.slice(0, 20)) {
    if (looksLikeSklandChar(e)) skl++;
    else if (looksLikeMaaOper(e)) maa++;
  }
  if (!skl && !maa) {
    if (un.envelope && (un.envelope.sourceFormat === 'maa' || un.envelope.source === 'maa')) return SOURCE_FORMATS.MAA;
    if (un.envelope && (un.envelope.sourceFormat === 'skland' || un.envelope.charInfoMap)) return SOURCE_FORMATS.SKLAND;
    return list.length === 0 ? SOURCE_FORMATS.SKLAND : null;
  }
  return skl >= maa ? SOURCE_FORMATS.SKLAND : SOURCE_FORMATS.MAA;
}

/** True when a payload is a collection of accounts rather than a single account. */
function isAccountCollection(payload) {
  if (isObj(payload) && Array.isArray(payload.accounts)) return true;
  if (!Array.isArray(payload) || payload.length === 0) return false;
  const first = payload.find((x) => x != null);
  if (!isObj(first)) return false;
  if (looksLikeMaaOper(first) || looksLikeSklandChar(first)) return false;
  return looksLikeNormalizedAccount(first) || !!unwrapAccountPayload(first);
}

// ---------------------------------------------------------------------------
// Char id resolution
// ---------------------------------------------------------------------------

function resolveCharId(entry, aliasResolver) {
  const raw = entry.charId != null ? entry.charId : (entry.id != null ? entry.id : null);
  if (typeof raw === 'string' && /^char_/.test(raw)) return raw;
  const candidates = [raw, entry.name, entry.nameZh, entry.appellation].filter((x) => x != null && x !== '');
  if (typeof aliasResolver === 'function') {
    for (const c of candidates) {
      const r = aliasResolver(String(c));
      if (typeof r === 'string' && r) return r;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Skland
// ---------------------------------------------------------------------------

/** Extract the FULL unlocked-module dictionary `{ equipId: maxLevel }` from Skland equip data. */
function extractSklandModules(c) {
  const out = {};
  const put = (id, lvl) => {
    if (typeof id !== 'string' || !id) return;
    const n = clampInt(lvl, 0, 3, 1);
    if (n <= 0) return;
    if (!(id in out) || out[id] < n) out[id] = n;
  };
  for (const key of ['equip', 'equips', 'equipList', 'modules']) {
    const src = c[key];
    if (Array.isArray(src)) {
      for (const e of src) {
        if (typeof e === 'string') put(e, 1);
        else if (isObj(e)) put(e.id || e.equipId || e.uniEquipId, e.level != null ? e.level : (e.lvl != null ? e.lvl : 1));
      }
    } else if (isObj(src)) {
      for (const [id, v] of Object.entries(src)) {
        if (isObj(v)) { if (v.locked === true || v.hide === 1) continue; put(id, v.level != null ? v.level : 1); }
        else put(id, v);
      }
    }
  }
  if (typeof c.defaultEquipId === 'string' && c.defaultEquipId && !(c.defaultEquipId in out)) put(c.defaultEquipId, 1);
  return out;
}

/** Extract `{ [skillIndex]: skillLevel 1..10 }` and `{ [skillId]: skillLevel }`. */
function extractSklandSkills(c) {
  const main = clampInt(c.mainSkillLvl, 1, 7, 1);
  const byIndex = {}; const byId = {};
  const list = Array.isArray(c.skills) ? c.skills : (isObj(c.skills) ? Object.entries(c.skills).map(([id, v]) => Object.assign({ id }, isObj(v) ? v : { specializeLevel: v })) : []);
  list.forEach((s, i) => {
    if (!isObj(s)) return;
    const spec = clampInt(s.specializeLevel != null ? s.specializeLevel : s.specLevel, 0, 3, 0);
    let lvl = main < 7 ? main : 7 + spec;
    if (s.level != null && toInt(s.level) !== null) lvl = clampInt(s.level, 1, 10, lvl);
    const idx = i + 1;
    byIndex[idx] = lvl;
    if (s.id || s.skillId) byId[s.id || s.skillId] = lvl;
  });
  return { mainSkillLvl: main, byIndex, byId };
}

function normalizeSklandChar(c, ctx) {
  const charId = resolveCharId(c, ctx.aliasResolver);
  if (!charId) throw new AdapterError('UNRESOLVED_CHAR', `无法解析干员 ID: ${c.charId || c.id || c.name}`);
  const pr = toInt(c.potentialRank);
  if (pr === null || pr < 0 || pr > 5) {
    throw new AdapterError('POTENTIAL_OUT_OF_RANGE', `森空岛 potentialRank 必须为 0..5，实际 ${JSON.stringify(c.potentialRank)}`, { charId });
  }
  const info = (ctx.charInfoMap && ctx.charInfoMap[charId]) || {};
  const skills = extractSklandSkills(c);
  const elite = clampInt(c.evolvePhase != null ? c.evolvePhase : c.elite, 0, 2, 0);
  return {
    charId,
    name: c.name || info.name || null,
    rarity: toInt(c.rarity != null ? c.rarity : info.rarity),
    profession: c.profession || info.profession || null,
    owned: true,
    elite,
    level: clampInt(c.level, 1, 90, 1),
    potential: pr + 1, // 0..5 -> 1..6
    trust: clampInt(c.favorPercent != null ? c.favorPercent : c.trust, 0, 200, 0),
    mainSkillLvl: skills.mainSkillLvl,
    skills: skills.byIndex,
    skillsById: skills.byId,
    defaultSkillId: c.defaultSkillId || null,
    unlockedModules: extractSklandModules(c),
    defaultEquipId: c.defaultEquipId || null,
    hasMasteryInfo: true,
    hasModuleInfo: true,
    sourceFormat: SOURCE_FORMATS.SKLAND,
    needsVerifyFields: []
  };
}

// ---------------------------------------------------------------------------
// MAA
// ---------------------------------------------------------------------------

function normalizeMaaOper(e, ctx) {
  const charId = resolveCharId(e, ctx.aliasResolver);
  if (!charId) throw new AdapterError('UNRESOLVED_CHAR', `无法解析干员 ID: ${e.id || e.name}`);
  if (e.own === false) return null; // not owned: simply absent from the box
  const pot = toInt(e.potential);
  if (pot === null || pot < 1 || pot > 6) {
    throw new AdapterError('POTENTIAL_OUT_OF_RANGE', `MAA potential 必须为 1..6，实际 ${JSON.stringify(e.potential)}`, { charId });
  }
  return {
    charId,
    name: e.name || null,
    rarity: toInt(e.rarity),
    profession: e.profession || null,
    owned: true,
    elite: clampInt(e.elite, 0, 2, 0),
    level: clampInt(e.level, 1, 90, 1),
    potential: pot, // already 1..6, never shifted
    trust: null,
    mainSkillLvl: null,
    skills: {},
    skillsById: {},
    defaultSkillId: null,
    unlockedModules: {},
    defaultEquipId: null,
    hasMasteryInfo: false,
    hasModuleInfo: false,
    sourceFormat: SOURCE_FORMATS.MAA,
    needsVerifyFields: ['skillLevel', 'moduleLevel']
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Normalize ONE account payload.
 * @returns {{ account, errors }}
 */
function normalizeAccount(payload, options = {}) {
  const errors = [];
  const fmt = options.format || detectFormat(payload);
  if (fmt === SOURCE_FORMATS.NORMALIZED) return { account: payload, errors };
  if (!fmt) throw new AdapterError('UNKNOWN_FORMAT', '无法识别的账号 JSON 格式（既不是森空岛也不是 MAA）');
  const un = unwrapAccountPayload(payload);
  if (!un) throw new AdapterError('UNKNOWN_FORMAT', '账号 JSON 缺少干员列表');
  const env = un.envelope || {};
  const status = isObj(env.status) ? env.status : {};
  const rawUid = status.uid || env.uid || env.source_uid || null;
  const name = options.name || env.nickName || env.nickname || status.name || env.name || env.accountName || null;
  const index = options.index != null ? options.index : 0;
  const accountId = options.accountId || env.accountId
    || (rawUid ? hashId(fmt === SOURCE_FORMATS.SKLAND ? 'skl_' : 'maa_', rawUid) : (name ? hashId(fmt + '_', name) : `${fmt}_${index + 1}`));
  const ctx = { aliasResolver: options.aliasResolver, charInfoMap: isObj(env.charInfoMap) ? env.charInfoMap : null };
  const list = Array.isArray(un.chars) ? un.chars : Object.entries(un.chars || {}).map(([k, v]) => (isObj(v) ? Object.assign({ charId: v.charId || k }, v) : v));
  const operators = {};
  list.forEach((entry, i) => {
    if (!isObj(entry)) { errors.push({ accountId, index: i, code: 'MALFORMED_ENTRY', message: '干员条目不是对象' }); return; }
    try {
      const op = fmt === SOURCE_FORMATS.SKLAND ? normalizeSklandChar(entry, ctx) : normalizeMaaOper(entry, ctx);
      if (!op) return;
      const prev = operators[op.charId];
      if (!prev || op.elite > prev.elite || (op.elite === prev.elite && op.level > prev.level)) operators[op.charId] = op;
    } catch (err) {
      errors.push({ accountId, index: i, charId: err.charId || entry.charId || entry.id || null, code: err.code || 'NORMALIZE_FAILED', message: err.message });
    }
  });
  const ops = Object.values(operators);
  const account = {
    accountId,
    name,
    sourceFormat: fmt,
    hasMasteryInfo: fmt === SOURCE_FORMATS.SKLAND,
    hasModuleInfo: fmt === SOURCE_FORMATS.SKLAND,
    operatorCount: ops.length,
    operators
  };
  return { account, errors };
}

/**
 * Batch import: accepts a single account payload, an array of payloads, an
 * array of accounts, or `{ accounts: [...] }`. Never throws on malformed
 * entries; returns `{ accounts, errors, stats }`.
 */
function importAccounts(input, options = {}) {
  const t0 = process.hrtime.bigint();
  const accounts = []; const errors = [];
  let payloads;
  if (isObj(input) && Array.isArray(input.accounts)) payloads = input.accounts;
  else if (isAccountCollection(input)) payloads = input;
  else if (Array.isArray(options.sources)) payloads = options.sources;
  else payloads = [input];
  const seen = new Set();
  payloads.forEach((p, i) => {
    try {
      const { account, errors: errs } = normalizeAccount(p, Object.assign({}, options, { index: i, name: undefined, accountId: undefined }, (options.names && options.names[i]) ? { name: options.names[i] } : {}));
      let id = account.accountId; let n = 2;
      while (seen.has(id)) id = `${account.accountId}_${n++}`;
      account.accountId = id; seen.add(id);
      accounts.push(account);
      for (const e of errs) errors.push(Object.assign({ source: i }, e, { accountId: id }));
    } catch (err) {
      errors.push({ source: i, code: err.code || 'IMPORT_FAILED', message: err.message });
    }
  });
  const byFormat = {};
  let operators = 0;
  for (const a of accounts) { byFormat[a.sourceFormat] = (byFormat[a.sourceFormat] || 0) + 1; operators += a.operatorCount; }
  const stats = {
    payloads: payloads.length,
    accounts: accounts.length,
    operators,
    errors: errors.length,
    byFormat,
    elapsedMs: Number(process.hrtime.bigint() - t0) / 1e6
  };
  return { accounts, errors, stats };
}

/**
 * Convert one normalized operator + the playbook's selected skill/module into
 * an `OperatorBuild`. Missing info (MAA) is assumed at M3 / Mod3 and listed in
 * `needsVerify`.
 */
function toOperatorBuild(op, slot, options = {}) {
  const skillIndex = clampInt(slot && slot.skillIndex, 1, 3, 1);
  const moduleId = (slot && slot.moduleId) || null;
  const needsVerify = [];
  const elite = op.elite;
  let skillLevel;
  if (op.hasMasteryInfo) {
    skillLevel = op.skills && op.skills[skillIndex] != null ? op.skills[skillIndex] : (op.mainSkillLvl || 1);
  } else {
    skillLevel = elite >= 2 ? (options.assumeSkillLevel || 10) : 7;
    if (elite >= 2) needsVerify.push({ charId: op.charId, field: 'skillLevel', assumed: skillLevel });
  }
  if (elite < 2) skillLevel = Math.min(skillLevel, 7);
  let moduleLevel = 0;
  if (moduleId) {
    if (op.hasModuleInfo) moduleLevel = (op.unlockedModules && op.unlockedModules[moduleId]) || 0;
    else if (elite >= 2) { moduleLevel = options.assumeModuleLevel || 3; needsVerify.push({ charId: op.charId, field: 'moduleLevel', assumed: moduleLevel }); }
  }
  if (elite < 2) moduleLevel = 0;
  return {
    build: {
      charId: op.charId,
      elite,
      level: op.level,
      potential: op.potential,
      trust: op.trust == null ? (options.assumeTrust != null ? options.assumeTrust : 200) : op.trust,
      skillIndex,
      skillLevel,
      moduleId,
      moduleLevel
    },
    needsVerify
  };
}

module.exports = {
  SOURCE_FORMATS,
  AdapterError,
  detectFormat,
  isAccountCollection,
  normalizeAccount,
  importAccounts,
  toOperatorBuild,
  extractSklandModules,
  extractSklandSkills,
  resolveCharId
};
