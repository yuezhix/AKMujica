'use strict';
/**
 * .akpack — portable, privacy-safe data pack for Mujica CC Studio.
 *
 * Wire format: UTF-8 JSON (optionally gzip-compressed; detected by magic 1f 8b).
 *   {
 *     format: 'akpack', formatVersion: 1, createdAt: ISO string,
 *     contentHash: sha256(canonicalJson(payload)),
 *     meta, stages, crisisRuneTrees, operatorPresets, windupFrames, playbooks, ...extra
 *   }
 * "payload" = every top-level key except the header keys. Canonical JSON sorts
 * object keys recursively so the hash is independent of key order.
 *
 * Privacy: packs must never carry account identifiers or bilibili links.
 * createAkpack strips them (default) or throws (privacy:'reject');
 * parseAkpack / validateAkpack reject such packs with PRIVACY_VIOLATION.
 */
const zlib = require('zlib');
const crypto = require('crypto');

const AKPACK_FORMAT = 'akpack';
const AKPACK_FORMAT_VERSION = 1;
const HEADER_KEYS = Object.freeze(['format', 'formatVersion', 'createdAt', 'contentHash']);
const PAYLOAD_DEFAULTS = Object.freeze({
  meta: () => ({}),
  stages: () => [],
  crisisRuneTrees: () => [],
  operatorPresets: () => [],
  windupFrames: () => [],
  playbooks: () => [],
});
const PAYLOAD_KEYS = Object.freeze(Object.keys(PAYLOAD_DEFAULTS));
const OPTIONAL_PAYLOAD_KEYS = Object.freeze(['customOperators', 'enemies', 'assets', 'operatorPrimitives', 'enemyMechanicTags']);
const ALL_KNOWN_PAYLOAD_KEYS = Object.freeze([...PAYLOAD_KEYS, ...OPTIONAL_PAYLOAD_KEYS]);
const ASSET_KINDS = Object.freeze(['avatars', 'skills', 'enemies']);
const MAX_ASSET_ICON_BYTES = 256 * 1024;       // 256 KB per .webp icon
const MAX_ASSET_TOTAL_BYTES = 20 * 1024 * 1024; // 20 MB total decoded icons per pack
const ASSET_ID_RE = /^[A-Za-z0-9_.-]+$/;
const SKILL_ASSET_ID_RE = /^[A-Za-z0-9_.\[\]-]+$/;

const PRIVACY_KEYS = new Set(['uid', 'source_uid', 'sourceuid']);
const PRIVACY_TEXT_RE = /bilibili\.com|b23\.tv|space\.bilibili/i;
const PRIVACY_STRIP_RE = /(?:https?:\/\/)?(?:[\w-]+\.)*(?:bilibili\.com|b23\.tv)(?:[/?#][^\s"'<>]*)?|space\.bilibili[^\s"'<>]*/gi;

class AkpackError extends Error {
  constructor(code, message, errors) {
    super(message);
    this.name = 'AkpackError';
    this.code = code;
    this.errors = errors || [{ code, path: '', message }];
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
}

/** JSON with recursively sorted object keys (arrays keep order). */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const s = JSON.stringify(value);
    return s === undefined ? 'null' : s;
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => (v === undefined || typeof v === 'function' ? 'null' : canonicalJson(v))).join(',') + ']';
  }
  if (typeof value.toJSON === 'function') return canonicalJson(value.toJSON());
  const keys = Object.keys(value).filter((k) => value[k] !== undefined && typeof value[k] !== 'function').sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractPayload(pack) {
  const payload = {};
  for (const k of Object.keys(pack)) if (!HEADER_KEYS.includes(k)) payload[k] = pack[k];
  return payload;
}

function computeContentHash(packOrPayload) {
  return sha256Hex(canonicalJson(extractPayload(packOrPayload)));
}

function joinPath(base, key) {
  if (typeof key === 'number') return `${base}[${key}]`;
  return base ? `${base}.${key}` : String(key);
}

/** Deep-scan for privacy violations. Returns [{ path, reason, kind }]. */
function findPrivacyViolations(value, basePath = '') {
  const out = [];
  const seen = new Set();
  (function walk(v, p) {
    if (typeof v === 'string') {
      if (PRIVACY_TEXT_RE.test(v)) out.push({ path: p, kind: 'link', reason: '包含 bilibili 链接/域名' });
      return;
    }
    if (v === null || typeof v !== 'object') return;
    if (seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, joinPath(p, i))); return; }
    for (const k of Object.keys(v)) {
      const kp = joinPath(p, k);
      if (PRIVACY_KEYS.has(k.toLowerCase())) out.push({ path: kp, kind: 'uid', reason: `禁止携带账号标识字段 "${k}"` });
      else if (PRIVACY_TEXT_RE.test(k)) out.push({ path: kp, kind: 'link-key', reason: '键名包含 bilibili 域名' });
      walk(v[k], kp);
    }
  })(value, basePath);
  return out;
}

function stripPrivacy(value) {
  if (typeof value === 'string') {
    if (!PRIVACY_TEXT_RE.test(value)) return value;
    const cleaned = value.replace(PRIVACY_STRIP_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
    return PRIVACY_TEXT_RE.test(cleaned) ? '' : cleaned;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripPrivacy);
  const out = {};
  for (const k of Object.keys(value)) {
    if (PRIVACY_KEYS.has(k.toLowerCase()) || PRIVACY_TEXT_RE.test(k)) continue;
    out[k] = stripPrivacy(value[k]);
  }
  return out;
}

function err(code, path, message) { return { code, path, message }; }

function validateWindupEntries(list, errors, warnings) {
  if (!Array.isArray(list)) { errors.push(err('INVALID_FIELD', 'windupFrames', 'windupFrames 必须是数组')); return; }
  const seen = new Set();
  list.forEach((e, i) => {
    const p = `windupFrames[${i}]`;
    if (!isPlainObject(e)) { errors.push(err('INVALID_WINDUP', p, '条目必须是对象')); return; }
    if (typeof e.charId !== 'string' || !e.charId.trim()) errors.push(err('INVALID_WINDUP', p + '.charId', 'charId 必须是非空字符串'));
    if (!(e.skillId === null || e.skillId === undefined || typeof e.skillId === 'string')) errors.push(err('INVALID_WINDUP', p + '.skillId', 'skillId 必须是字符串或 null'));
    if (!Number.isInteger(e.windupFrames) || e.windupFrames < 0) errors.push(err('INVALID_WINDUP', p + '.windupFrames', 'windupFrames 必须是 >=0 的整数帧'));
    if (typeof e.baselineAspd !== 'number' || !Number.isFinite(e.baselineAspd) || e.baselineAspd <= 0) errors.push(err('INVALID_WINDUP', p + '.baselineAspd', 'baselineAspd 必须是 >0 的数字'));
    if (e.recordedAt === undefined || e.recordedAt === null || e.recordedAt === '') warnings.push(err('WINDUP_NO_TIMESTAMP', p + '.recordedAt', '缺少 recordedAt'));
    else if (typeof e.recordedAt !== 'string' || Number.isNaN(Date.parse(e.recordedAt))) warnings.push(err('WINDUP_BAD_TIMESTAMP', p + '.recordedAt', 'recordedAt 不是可解析的时间'));
    const key = `${e.charId}|${e.skillId == null ? '' : e.skillId}|${e.baselineAspd}`;
    if (seen.has(key)) warnings.push(err('WINDUP_DUPLICATE', p, `重复的前摇记录 ${key}`));
    seen.add(key);
  });
}

function isValidWebpBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  return buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP';
}

function validateAssetEntry(kind, rawKey, rawB64) {
  if (!ASSET_KINDS.includes(kind)) {
    return { ok: false, code: 'INVALID_ASSET_KIND', message: `不支持的图标分类 "${kind}"` };
  }
  const key = String(rawKey || '').trim();
  const re = kind === 'skills' ? SKILL_ASSET_ID_RE : ASSET_ID_RE;
  if (!key || !re.test(key) || key.includes('..') || key === '.' || key.includes('/') || key.includes('\\')) {
    return { ok: false, code: 'INVALID_ASSET_KEY', message: `图标文件名非法："${key}"` };
  }
  if (typeof rawB64 !== 'string' || !rawB64.trim()) {
    return { ok: false, code: 'INVALID_ASSET_DATA', message: `图标 "${key}" 必须是非空 base64 字符串` };
  }
  const cleaned = rawB64.replace(/^data:image\/webp;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    return { ok: false, code: 'INVALID_ASSET_DATA', message: `图标 "${key}" 不是合法 base64` };
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length > MAX_ASSET_ICON_BYTES) {
    return { ok: false, code: 'ASSET_TOO_LARGE', message: `图标 "${key}" 体积 ${buf.length}B 超出单文件上限 ${MAX_ASSET_ICON_BYTES}B` };
  }
  if (!isValidWebpBuffer(buf)) {
    return { ok: false, code: 'INVALID_WEBP', message: `图标 "${key}" 不是有效的 WebP 文件（缺少 RIFF/WEBP 头）` };
  }
  const fileName = key.toLowerCase().endsWith('.webp') ? key : `${key}.webp`;
  return { ok: true, fileName, buffer: buf };
}

function validateAssetsSection(assets, errors) {
  if (!isPlainObject(assets)) {
    errors.push(err('INVALID_FIELD', 'assets', 'assets 必须是对象（按 avatars / skills / enemies 分组）'));
    return;
  }
  let totalBytes = 0;
  for (const kind of Object.keys(assets)) {
    if (!ASSET_KINDS.includes(kind)) {
      errors.push(err('INVALID_ASSET_KIND', `assets.${kind}`, `不支持的图标分类 "${kind}"`));
      continue;
    }
    const bucket = assets[kind];
    if (!isPlainObject(bucket)) {
      errors.push(err('INVALID_FIELD', `assets.${kind}`, `assets.${kind} 必须是 { id: base64 } 对象`));
      continue;
    }
    for (const [k, v] of Object.entries(bucket)) {
      const check = validateAssetEntry(kind, k, v);
      if (!check.ok) {
        errors.push(err(check.code, `assets.${kind}.${k}`, check.message));
      } else {
        totalBytes += check.buffer.length;
      }
    }
  }
  if (totalBytes > MAX_ASSET_TOTAL_BYTES) {
    errors.push(err('ASSETS_TOTAL_TOO_LARGE', 'assets', `图标总大小 ${totalBytes}B 超出上限 ${MAX_ASSET_TOTAL_BYTES}B`));
  }
}

function validatePayloadShape(pack, errors, warnings) {
  if ('meta' in pack && !isPlainObject(pack.meta)) errors.push(err('INVALID_FIELD', 'meta', 'meta 必须是对象'));
  for (const k of ['stages', 'crisisRuneTrees']) {
    if (k in pack && !Array.isArray(pack[k])) errors.push(err('INVALID_FIELD', k, `${k} 必须是数组`));
  }
  for (const k of ['operatorPresets', 'playbooks', 'customOperators', 'enemies', 'operatorPrimitives', 'enemyMechanicTags']) {
    if (k in pack && !Array.isArray(pack[k]) && !isPlainObject(pack[k])) errors.push(err('INVALID_FIELD', k, `${k} 必须是数组或对象`));
  }
  if ('windupFrames' in pack) validateWindupEntries(pack.windupFrames, errors, warnings);
  if (Array.isArray(pack.stages)) {
    pack.stages.forEach((s, i) => {
      if (!isPlainObject(s)) errors.push(err('INVALID_FIELD', `stages[${i}]`, '关卡条目必须是对象'));
      else if (!s.levelId && !s.stageId && !s.id && !(s.stage && s.stage.stageId)) warnings.push(err('STAGE_NO_ID', `stages[${i}]`, '关卡条目缺少 levelId/stageId'));
    });
  }
  if ('customOperators' in pack && pack.customOperators != null) {
    const ops = Array.isArray(pack.customOperators) ? pack.customOperators : Object.values(pack.customOperators);
    ops.forEach((o, i) => {
      if (!isPlainObject(o)) errors.push(err('INVALID_FIELD', `customOperators[${i}]`, '干员条目必须是对象'));
      else if (!(o.charId || o.char_id || o.presetId || (o.operator && o.operator.charId))) {
        errors.push(err('INVALID_OPERATOR', `customOperators[${i}]`, '干员条目缺少 charId'));
      }
    });
  }
  if ('enemies' in pack && pack.enemies != null) {
    const ens = Array.isArray(pack.enemies) ? pack.enemies : Object.values(pack.enemies);
    ens.forEach((e, i) => {
      if (!isPlainObject(e)) errors.push(err('INVALID_FIELD', `enemies[${i}]`, '敌人条目必须是对象'));
      else if (!(e.enemyId || e.enemy_id || e.id || e.Key)) {
        errors.push(err('INVALID_ENEMY', `enemies[${i}]`, '敌人条目缺少 enemyId'));
      }
    });
  }
  if ('operatorPrimitives' in pack && pack.operatorPrimitives != null) {
    const prims = Array.isArray(pack.operatorPrimitives)
      ? pack.operatorPrimitives
      : Object.values(pack.operatorPrimitives).flat();
    prims.forEach((pr, i) => {
      if (!isPlainObject(pr)) errors.push(err('INVALID_FIELD', `operatorPrimitives[${i}]`, '干员原语条目必须是对象'));
      else if (!(pr.charId || pr.char_id)) errors.push(err('INVALID_PRIMITIVE', `operatorPrimitives[${i}]`, '干员原语条目缺少 charId'));
      else if (!(pr.primitive || pr.primitiveZh)) errors.push(err('INVALID_PRIMITIVE', `operatorPrimitives[${i}]`, '干员原语条目缺少 primitive / primitiveZh'));
    });
  }
  if ('enemyMechanicTags' in pack && pack.enemyMechanicTags != null) {
    const tags = Array.isArray(pack.enemyMechanicTags) ? pack.enemyMechanicTags : Object.values(pack.enemyMechanicTags);
    tags.forEach((et, i) => {
      if (!isPlainObject(et)) errors.push(err('INVALID_FIELD', `enemyMechanicTags[${i}]`, '敌人机制标签条目必须是对象'));
      else if (!(et.enemyId || et.enemy_id)) errors.push(err('INVALID_ENEMY_TAG', `enemyMechanicTags[${i}]`, '敌人机制标签条目缺少 enemyId'));
    });
  }
  if ('assets' in pack && pack.assets != null) {
    validateAssetsSection(pack.assets, errors);
  }
  for (const k of Object.keys(pack)) {
    if (!HEADER_KEYS.includes(k) && !ALL_KNOWN_PAYLOAD_KEYS.includes(k)) warnings.push(err('UNKNOWN_FIELD', k, `未知顶层字段 "${k}"（已保留）`));
  }
  const empty = ALL_KNOWN_PAYLOAD_KEYS.every((k) => {
    const v = pack[k];
    if (v === undefined || v === null) return true;
    if (Array.isArray(v)) return v.length === 0;
    if (isPlainObject(v)) {
      if (k === 'meta') return true;
      if (k === 'assets') return Object.values(v).every((b) => !isPlainObject(b) || Object.keys(b).length === 0);
      return Object.keys(v).length === 0;
    }
    return false;
  });
  if (empty) warnings.push(err('EMPTY_PACK', '', '数据包不含任何内容'));
}

/** Validate a parsed pack object. Never throws. */
function validateAkpack(obj) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(obj)) {
    errors.push(err('INVALID_STRUCTURE', '', 'akpack 必须是 JSON 对象'));
    return { ok: false, errors, warnings };
  }
  if (obj.format !== AKPACK_FORMAT) errors.push(err('INVALID_FORMAT', 'format', `format 必须为 "${AKPACK_FORMAT}"`));
  if (!Number.isInteger(obj.formatVersion)) errors.push(err('INVALID_FORMAT', 'formatVersion', 'formatVersion 必须是整数'));
  else if (obj.formatVersion > AKPACK_FORMAT_VERSION) errors.push(err('UNSUPPORTED_VERSION', 'formatVersion', `不支持的 formatVersion ${obj.formatVersion}（当前支持 ${AKPACK_FORMAT_VERSION}）`));
  else if (obj.formatVersion < 1) errors.push(err('INVALID_FORMAT', 'formatVersion', 'formatVersion 必须 >= 1'));
  if (typeof obj.createdAt !== 'string' || Number.isNaN(Date.parse(obj.createdAt))) warnings.push(err('BAD_CREATED_AT', 'createdAt', 'createdAt 缺失或无法解析'));

  for (const v of findPrivacyViolations(obj)) errors.push(err('PRIVACY_VIOLATION', v.path, v.reason));

  if (typeof obj.contentHash !== 'string' || !/^[0-9a-f]{64}$/i.test(obj.contentHash)) {
    errors.push(err('HASH_MISSING', 'contentHash', 'contentHash 缺失或格式错误'));
  } else if (computeContentHash(obj) !== obj.contentHash.toLowerCase()) {
    errors.push(err('HASH_MISMATCH', 'contentHash', '内容哈希不匹配：数据包已被修改或损坏'));
  }
  validatePayloadShape(obj, errors, warnings);
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Build an akpack Buffer.
 * @param {object} content { meta, stages, crisisRuneTrees, operatorPresets, windupFrames, playbooks, ...extra }
 * @param {object} [opts] { gzip:boolean, privacy:'strip'|'reject', createdAt, space }
 */
function createAkpack(content, opts = {}) {
  const options = Object.assign({ gzip: false, privacy: 'strip', space: 0 }, opts);
  if (!['strip', 'reject'].includes(options.privacy)) throw new AkpackError('INVALID_OPTION', `未知 privacy 选项 ${options.privacy}`);
  if (content !== undefined && content !== null && !isPlainObject(content)) throw new AkpackError('INVALID_STRUCTURE', 'akpack 内容必须是对象');
  // Plain JSON clone: drops undefined/functions exactly as the wire format would.
  let payload = JSON.parse(JSON.stringify(content || {}));
  for (const k of HEADER_KEYS) delete payload[k];
  for (const k of PAYLOAD_KEYS) if (payload[k] === undefined) payload[k] = PAYLOAD_DEFAULTS[k]();

  const violations = findPrivacyViolations(payload);
  if (violations.length) {
    if (options.privacy === 'reject') {
      throw new AkpackError('PRIVACY_VIOLATION', `数据包包含隐私信息：${violations.map((v) => v.path).join(', ')}`,
        violations.map((v) => err('PRIVACY_VIOLATION', v.path, v.reason)));
    }
    payload = stripPrivacy(payload);
  }

  const errors = [];
  const warnings = [];
  validatePayloadShape(payload, errors, warnings);
  if (errors.length) throw new AkpackError(errors[0].code, `数据包内容无效：${errors.map((e) => `${e.path} ${e.message}`).join('; ')}`, errors);

  const createdAt = options.createdAt ? new Date(options.createdAt).toISOString() : new Date().toISOString();
  const pack = Object.assign({
    format: AKPACK_FORMAT,
    formatVersion: AKPACK_FORMAT_VERSION,
    createdAt,
    contentHash: computeContentHash(payload),
  }, payload);
  const buf = Buffer.from(JSON.stringify(pack, null, options.space || 0), 'utf8');
  return options.gzip ? zlib.gzipSync(buf) : buf;
}

function isGzip(buf) {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/** Decode Buffer/Uint8Array/string (plain or gzip) into JSON text. */
function decodeAkpackText(input) {
  let buf;
  if (typeof input === 'string') buf = Buffer.from(input, 'utf8');
  else if (Buffer.isBuffer(input)) buf = input;
  else if (input instanceof Uint8Array || input instanceof ArrayBuffer) buf = Buffer.from(input);
  else throw new AkpackError('INVALID_INPUT', 'parseAkpack 需要 Buffer 或字符串');
  if (isGzip(buf)) {
    try { buf = zlib.gunzipSync(buf); } catch (e) { throw new AkpackError('INVALID_GZIP', `gzip 解压失败：${e.message}`); }
  }
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

/** Parse + validate. Throws AkpackError (code = first error code) on any error. */
function parseAkpack(bufferOrString, opts = {}) {
  let obj;
  if (isPlainObject(bufferOrString)) obj = bufferOrString;
  else {
    const text = decodeAkpackText(bufferOrString);
    try { obj = JSON.parse(text); } catch (e) { throw new AkpackError('INVALID_JSON', `akpack 不是有效 JSON：${e.message}`); }
  }
  const result = validateAkpack(obj);
  if (!result.ok) {
    const priv = result.errors.find((e) => e.code === 'PRIVACY_VIOLATION');
    const first = priv || result.errors[0];
    const e = new AkpackError(first.code, `akpack 校验失败：${result.errors.map((x) => `[${x.code}] ${x.path} ${x.message}`).join('; ')}`, result.errors);
    e.warnings = result.warnings;
    throw e;
  }
  if (opts.withReport) return { pack: obj, warnings: result.warnings };
  return obj;
}

module.exports = {
  AKPACK_FORMAT,
  AKPACK_FORMAT_VERSION,
  AKPACK_PAYLOAD_KEYS: PAYLOAD_KEYS,
  AKPACK_OPTIONAL_KEYS: OPTIONAL_PAYLOAD_KEYS,
  ASSET_KINDS,
  MAX_ASSET_ICON_BYTES,
  MAX_ASSET_TOTAL_BYTES,
  AkpackError,
  canonicalJson,
  computeContentHash,
  findPrivacyViolations,
  stripPrivacy,
  isValidWebpBuffer,
  validateAssetEntry,
  createAkpack,
  parseAkpack,
  validateAkpack,
  isGzip,
};
