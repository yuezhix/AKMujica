'use strict';
/**
 * Bilingual Simulation Primitive Catalog (16 canonical primitives) for Mujica CC Studio.
 *
 * Bridges strict engine-level primitive codes with idiomatic Chinese names,
 * human-readable summaries, gap/counter tags, blackboard traceability, source
 * confidence markers (`rule` | `llm_draft` | `verified`), and `rngRisk` tags.
 *
 * Zero DOM / zero Electron — usable from forward_sim, client_db, hot_update,
 * sandbox_bridge, studio MCP server, and validation gates.
 */

const VALID_SOURCES = Object.freeze(['rule', 'llm_draft', 'verified']);
const VALID_RNG_KINDS = Object.freeze(['prob', 'on_hit_sp', 'random_target']);

const PRIMITIVE_SPECS = Object.freeze({
  CONTROL_SPAN: Object.freeze({
    code: 'CONTROL_SPAN',
    zh: '控场窗口',
    category: 'control',
    aliases: ['控场窗口', '控场', '控制', '硬控', '软控', '永控', '晕眩', '沉睡', '睡眠', '束缚', '停顿', '冻结', '浮空', '沉默', '麻痹', '恐惧', '战栗'],
    gapTags: ['控场', '永控', '睡眠', '束缚', '停顿', '晕眩', '冻结', '沉默', '浮空', 'control'],
    descriptionZh: '对敌方施加带精确帧长的控制状态（或友方沉睡控场），引擎逐帧检测免疫冲突与断控空窗。',
    paramKeys: ['side', 'status', 'durationSec', 'maxTargets', 'radius', 'tiedToSkill', 'includeSelf', 'targets'],
  }),
  DAMAGE_HIT: Object.freeze({
    code: 'DAMAGE_HIT',
    zh: '爆发打击',
    category: 'offense',
    aliases: ['爆发打击', '爆发', '输出', '直伤', '连击', '真伤', '爆发输出'],
    gapTags: ['爆发', '输出', '真伤', '多目标', '破甲', 'burst', 'dps', 'true_dmg'],
    descriptionZh: '执行高倍率物理/法术/真实伤害打击，支持多目标、连击与附加控制/元素累积。',
    paramKeys: ['atkScale', 'atkPct', 'damageType', 'maxTargets', 'radius', 'hits', 'defShredFlat', 'defShredPct', 'flatShred', 'pctShred', 'stunSec', 'element', 'elementRatio'],
  }),
  DP_GAIN: Object.freeze({
    code: 'DP_GAIN',
    zh: '产费',
    category: 'economy',
    aliases: ['产费', '回费', '爆费', '初动产费', '部署费用回复'],
    gapTags: ['产费', '初动产费', '回费', '先锋', 'dp', 'dp_gain', 'vanguard'],
    descriptionZh: '立即、持续、击杀或命中回复部署费用（自动叠加合约回费倍率词条）。',
    paramKeys: ['amount', 'total', 'overSec', 'perHit', 'onKill'],
  }),
  ELEMENT_BUILDUP: Object.freeze({
    code: 'ELEMENT_BUILDUP',
    zh: '元素损伤',
    category: 'element',
    aliases: ['元素损伤', '损伤', '跨免疫元素', '凋亡', '灼燃', '神经', '侵蚀', '爆裂'],
    gapTags: ['元素损伤', '跨免疫元素', '凋亡', '灼燃', '神经', '侵蚀', 'element', 'necrosis', 'burn', 'nervous', 'corrosion'],
    descriptionZh: '积累凋亡/灼燃/神经/侵蚀元素损伤条（普精1000 / 领袖2000 爆条，跨传统物法免控）。',
    paramKeys: ['element', 'atkRatio', 'flat', 'maxTargets', 'radius'],
  }),
  DISPLACE_TELEPORT: Object.freeze({
    code: 'DISPLACE_TELEPORT',
    zh: '位移传送',
    category: 'displace',
    aliases: ['位移传送', '传送', '回溯传送', '拉至身前', '播种回溯'],
    gapTags: ['传送', '位移', '回溯', '拉人', 'teleport', 'displace'],
    descriptionZh: '强制空间传送（如黍3技播种回溯、余2技强制拉至身前），受敌人传送免疫约束。',
    paramKeys: ['mode', 'radius', 'maxDistance', 'sowTiles', 'occupiedAtkPct', 'occupiedAspd'],
  }),
  BUFF_AURA: Object.freeze({
    code: 'BUFF_AURA',
    zh: '光环增益',
    category: 'support',
    aliases: ['光环增益', '光环', '拐', '增益', '阵营光环', '攻速拐', '攻击拐'],
    gapTags: ['光环', '增益', '拐', '攻速拐', '攻击拐', '阵营光环', 'aura', 'buff'],
    descriptionZh: '为在场或特定阵营/职业干员提供攻速、攻击、生命或周期技力光环加成。',
    paramKeys: ['kind', 'attackSpeed', 'atk', 'atkPct', 'maxHp', 'def', 'sp', 'intervalSec', 'value', 'groupId', 'nationIds', 'profession', 'minSameProfession', 'minDistinct', 'minGroupInSquad', 'radius'],
  }),
  DEBUFF_SHRED: Object.freeze({
    code: 'DEBUFF_SHRED',
    zh: '削弱增伤',
    category: 'debuff',
    aliases: ['削弱增伤', '减防', '破甲', '减法抗', '减抗', '脆弱', '虚弱', '增伤', '易伤'],
    gapTags: ['破甲', '减防', '减法抗', '减抗', '脆弱', '虚弱', '削弱增伤', 'shred', 'fragile', 'weaken', 'debuff'],
    descriptionZh: '削弱敌方防御/法抗（固定与百分比），或施加脆弱增伤乘区/虚弱减攻。',
    paramKeys: ['defShredFlat', 'defShredPct', 'resShredFlat', 'resShredPct', 'fragile', 'weaken', 'dmgAmp', 'durationSec', 'maxTargets', 'radius'],
  }),
  DISPLACE_FORCE: Object.freeze({
    code: 'DISPLACE_FORCE',
    zh: '力度位移',
    category: 'displace',
    aliases: ['力度位移', '推拉', '推人', '拉人', '特种推拉', '大力推拉'],
    gapTags: ['推拉', '位移', '力度位移', '推', '拉', 'push', 'pull', 'force'],
    descriptionZh: '基于推拉力度等级与敌人重量（massLevel）差值判定真实位移格数与打断效果。',
    paramKeys: ['direction', 'forceLevel', 'maxTargets', 'radius'],
  }),
  HEAL_SHIELD: Object.freeze({
    code: 'HEAL_SHIELD',
    zh: '治疗护盾',
    category: 'sustain',
    aliases: ['治疗护盾', '治疗', '回血', '奶', '护盾', '屏障', '抬血'],
    gapTags: ['治疗', '护盾', '回血', '续航', 'heal', 'shield', 'sustain'],
    descriptionZh: '为友方恢复生命或施加可吸收伤害的护盾，支撑高难高压波次站场。',
    paramKeys: ['healScale', 'healFlat', 'hotPerSec', 'shieldAmount', 'shieldAtkRatio', 'durationSec', 'maxTargets', 'radius'],
  }),
  UNDYING_SANCTUARY: Object.freeze({
    code: 'UNDYING_SANCTUARY',
    zh: '免死庇护',
    category: 'sustain',
    aliases: ['免死庇护', '免死', '锁血', '不屈', '庇护', '减伤', '闪避', '抵挡'],
    gapTags: ['免死', '锁血', '庇护', '减伤', '抗压', 'undying', 'sanctuary', 'dodge'],
    descriptionZh: '提供锁血不屈（免死窗口）、百分比庇护减伤或物理/法术闪避与次数抵挡。',
    paramKeys: ['undyingSec', 'sanctuary', 'dodgePhysical', 'dodgeArts', 'blockHits', 'durationSec', 'targetScope', 'radius'],
  }),
  SP_BATTERY: Object.freeze({
    code: 'SP_BATTERY',
    zh: '技力充能',
    category: 'sp',
    aliases: ['技力充能', '技力拐', '充电', '充电宝', '回技力', '初动技力'],
    gapTags: ['技力拐', '技力充能', '充电', '初动技力', 'sp_battery', 'sp'],
    descriptionZh: '为队友或自身直接回复技力、提升技力恢复速率或提供落地初始技力加成。',
    paramKeys: ['spAmount', 'spRateAdd', 'initSpAdd', 'intervalSec', 'targetScope', 'profession', 'radius', 'onDeploy'],
  }),
  REDEPLOY_MOD: Object.freeze({
    code: 'REDEPLOY_MOD',
    zh: '再部署修正',
    category: 'tempo',
    aliases: ['再部署修正', '再部署', '快活', '减再部署', '撤退返费', '全额返费'],
    gapTags: ['再部署', '快活', '撤退返费', 'redeploy', 'fast_redeploy'],
    descriptionZh: '缩短自身或全队再部署冷却时间，或提高撤退返还部署费用比例。',
    paramKeys: ['respawnMul', 'respawnDeltaSec', 'retreatRefundRatio', 'fullRefundOnRetreat', 'scope'],
  }),
  AMMO_COUNT: Object.freeze({
    code: 'AMMO_COUNT',
    zh: '弹药制结算',
    category: 'offense',
    aliases: ['弹药制结算', '弹药', '子弹', '弹药制', '可手动关闭'],
    gapTags: ['弹药', '弹药制', '可开关', 'ammo'],
    descriptionZh: '技能按弹药数量结算，每次攻击消耗弹药且无目标时不空耗，支持提前手动关闭。',
    paramKeys: ['ammo', 'manualCancel', 'consumePerAttack'],
  }),
  STEALTH_REVEAL: Object.freeze({
    code: 'STEALTH_REVEAL',
    zh: '反隐视野',
    category: 'utility',
    aliases: ['反隐视野', '反隐', '破隐', '真视', '视野'],
    gapTags: ['反隐', '破隐', '反隐视野', 'stealth_reveal', 'anti_stealth'],
    descriptionZh: '揭示范围内敌人的隐匿/迷彩状态，使其可被全队正常索敌与输出。',
    paramKeys: ['radius', 'durationSec', 'always'],
  }),
  SUMMON_TOKEN: Object.freeze({
    code: 'SUMMON_TOKEN',
    zh: '召唤物协同',
    category: 'summon',
    aliases: ['召唤物协同', '召唤物', '召唤', '分身', '装置', '不占部署位'],
    gapTags: ['召唤', '召唤物', '分身', 'summon', 'token'],
    descriptionZh: '部署或联动专属召唤物（可标注上限与是否占用部署位），用于卡位、借视野或同步爆发。',
    paramKeys: ['tokenKey', 'maxCount', 'occupyDeployLimit'],
  }),
  CUSTOM_NOTE: Object.freeze({
    code: 'CUSTOM_NOTE',
    zh: '特殊机制备注',
    category: 'note',
    aliases: ['特殊机制备注', '特殊机制', '机制备注', '备注'],
    gapTags: ['特殊机制', 'custom_note'],
    descriptionZh: '难以简化为单一标准公式的复合机制备注，供 AI 构思与组员审阅，仿真执行器安全旁路。',
    paramKeys: ['noteZh', 'needsReview'],
  }),
});

const CANONICAL_CODES = Object.freeze(Object.keys(PRIMITIVE_SPECS));

// Reverse lookup map: lowercased code / Chinese name / alias -> canonical code
const ALIAS_TO_CODE = new Map();
for (const spec of Object.values(PRIMITIVE_SPECS)) {
  ALIAS_TO_CODE.set(spec.code.toLowerCase(), spec.code);
  ALIAS_TO_CODE.set(spec.zh.toLowerCase(), spec.code);
  for (const a of spec.aliases) {
    ALIAS_TO_CODE.set(String(a).trim().toLowerCase(), spec.code);
  }
}

function normalizePrimitiveCode(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (PRIMITIVE_SPECS[s]) return s;
  const upper = s.toUpperCase();
  if (PRIMITIVE_SPECS[upper]) return upper;
  const hit = ALIAS_TO_CODE.get(s.toLowerCase());
  return hit || null;
}

function getPrimitiveSpec(raw) {
  const code = normalizePrimitiveCode(raw);
  return code ? PRIMITIVE_SPECS[code] : null;
}

function listPrimitiveSpecs() {
  return CANONICAL_CODES.map((c) => PRIMITIVE_SPECS[c]);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Normalize a single primitive effect object:
 *  - Maps Chinese primitive names / aliases (e.g. `削弱增伤`, `产费`, `反隐`) to canonical code
 *  - Syncs `params` <-> top-level keys so forward_sim reads fast flat fields while UI/MCP keep structured `params`
 *  - Guarantees `primitiveZh`, `source`, `bbKeys`, `rngRisk` shapes
 */
function normalizePrimitiveEffect(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw._normPrim === true) return raw;
  const code = normalizePrimitiveCode(raw.primitive || raw.primitiveZh || raw.type || raw.code);
  if (!code) return null;
  const spec = PRIMITIVE_SPECS[code];
  const params = isPlainObject(raw.params) ? Object.assign({}, raw.params) : {};

  // Hoist flat fields into params and mirror params onto flat object for zero-overhead sim access
  const out = Object.assign({}, raw, params, {
    _normPrim: true,
    primitive: code,
    primitiveZh: spec.zh,
    on: raw.on || raw.onTrigger || raw.on_trigger || 'activate',
    source: VALID_SOURCES.includes(raw.source) ? raw.source : 'rule',
    bbKeys: Array.isArray(raw.bbKeys) ? raw.bbKeys.map(String) : (Array.isArray(raw.bb_keys) ? raw.bb_keys.map(String) : []),
    rngRisk: normalizeRngRisk(raw.rngRisk || raw.rng_risk),
  });

  // Backfill structured params from known paramKeys
  for (const pk of spec.paramKeys) {
    if (out[pk] !== undefined && params[pk] === undefined) params[pk] = out[pk];
  }
  out.params = params;
  out.labelZh = String(raw.labelZh || raw.label_zh || buildDefaultLabelZh(code, params)).trim();
  out.summaryZh = String(raw.summaryZh || raw.summary_zh || out.labelZh).trim();
  return out;
}

function normalizeRngRisk(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const kind = VALID_RNG_KINDS.includes(raw) ? raw : 'prob';
    return { kind, prob: null, noteZh: kind === 'on_hit_sp' ? '受击回复技力（依赖敌方攻击频率）' : (kind === 'random_target' ? '随机索敌（存在凹点）' : '概率触发') };
  }
  if (!isPlainObject(raw)) return null;
  const kind = VALID_RNG_KINDS.includes(raw.kind) ? raw.kind : 'prob';
  const prob = raw.prob != null && Number.isFinite(Number(raw.prob)) ? Number(raw.prob) : null;
  return {
    kind,
    prob,
    noteZh: String(raw.noteZh || raw.note || (kind === 'prob' && prob != null ? `概率触发（${Math.round(prob * 100)}%）` : (kind === 'on_hit_sp' ? '受击回复技力' : '随机索敌'))),
  };
}

function buildDefaultLabelZh(code, p) {
  const spec = PRIMITIVE_SPECS[code];
  const zh = spec ? spec.zh : code;
  if (!isPlainObject(p)) return zh;
  if (code === 'CONTROL_SPAN' && p.status) {
    const stZh = { sleep: '沉睡', stun: '晕眩', root: '束缚', sluggish: '停顿', frozen: '冻结', levitate: '浮空', silence: '沉默', tremble: '战栗', palsy: '麻痹', attract: '吸引', feared: '恐惧' }[p.status] || p.status;
    return p.durationSec ? `${stZh} ${p.durationSec}秒` : stZh;
  }
  if (code === 'DP_GAIN') {
    if (p.total && p.overSec) return `持续产费 +${p.total} (${p.overSec}秒)`;
    if (p.amount) return `立即产费 +${p.amount}`;
    if (p.perHit) return `攻击产费 +${p.perHit}`;
    if (p.onKill) return `击杀产费 +${p.onKill}`;
  }
  if (code === 'DEBUFF_SHRED') {
    const bits = [];
    if (p.defShredPct) bits.push(`减防-${Math.round(p.defShredPct * 100)}%`);
    if (p.defShredFlat) bits.push(`减防-${p.defShredFlat}`);
    if (p.resShredPct) bits.push(`减抗-${Math.round(p.resShredPct * 100)}%`);
    if (p.resShredFlat) bits.push(`减抗-${p.resShredFlat}`);
    if (p.fragile) bits.push(`脆弱+${Math.round(p.fragile * 100)}%`);
    if (p.weaken) bits.push(`虚弱-${Math.round(p.weaken * 100)}%`);
    if (p.dmgAmp) bits.push(`增伤+${Math.round(p.dmgAmp * 100)}%`);
    return bits.length ? bits.join(' / ') : zh;
  }
  if (code === 'ELEMENT_BUILDUP' && p.element) {
    const elZh = { NECROSIS: '凋亡损伤', BURN: '灼燃损伤', NERVOUS: '神经损伤', CORROSION: '侵蚀损伤', BLAST: '爆裂损伤' }[String(p.element).toUpperCase()] || p.element;
    return p.atkRatio ? `${elZh} ${Math.round(p.atkRatio * 100)}%攻` : elZh;
  }
  if (code === 'DISPLACE_FORCE') {
    const dirZh = p.direction === 'pull' ? '拉动' : '推动';
    return `${dirZh} 力度${p.forceLevel != null ? p.forceLevel : 1}`;
  }
  if (code === 'AMMO_COUNT' && p.ammo) return `弹药 ${p.ammo} 发`;
  if (code === 'SP_BATTERY') {
    if (p.spAmount) return `充能 +${p.spAmount} 技力`;
    if (p.initSpAdd) return `初动技力 +${p.initSpAdd}`;
    if (p.spRateAdd) return `技力回复 +${Math.round(p.spRateAdd * 100)}%`;
  }
  if (code === 'UNDYING_SANCTUARY') {
    if (p.undyingSec) return `锁血免死 ${p.undyingSec}秒`;
    if (p.sanctuary) return `庇护减伤 ${Math.round(p.sanctuary * 100)}%`;
  }
  if (code === 'STEALTH_REVEAL') return '反隐视野';
  if (code === 'REDEPLOY_MOD') {
    if (p.fullRefundOnRetreat) return '撤退全额返费';
    if (p.respawnMul) return `再部署时间 ×${p.respawnMul}`;
    if (p.respawnDeltaSec) return `再部署 ${p.respawnDeltaSec}秒`;
  }
  if (code === 'SUMMON_TOKEN') return p.maxCount ? `召唤物上限 ${p.maxCount}` : zh;
  return zh;
}

/**
 * Strict validation gate for user-edited or LLM-drafted primitives.
 * Checks:
 *   1. Valid canonical primitive code (or Chinese name mappable to one)
 *   2. Valid `source` (`rule` | `llm_draft` | `verified`) and finite numeric params
 *   3. Optional blackboard traceability check: when `blackboard` map is provided and
 *      `enforceBlackboardTrace` is true (required for `llm_draft`), every numeric
 *      multiplier/duration referenced via `bbKeys` must match an actual official
 *      blackboard value (within floating tolerance or percentage x100).
 */
function validatePrimitiveEffect(raw, opts = {}) {
  const errors = [];
  if (!isPlainObject(raw)) return { valid: false, errors: ['原语必须是对象'], normalized: null };
  const code = normalizePrimitiveCode(raw.primitive || raw.primitiveZh || raw.type || raw.code);
  if (!code) errors.push(`未知原语类型：${raw.primitive || raw.primitiveZh || '(空)'}`);
  if (raw.source && !VALID_SOURCES.includes(raw.source)) {
    errors.push(`非法来源标记 source="${raw.source}"（仅支持 ${VALID_SOURCES.join('/')}）`);
  }
  const norm = code ? normalizePrimitiveEffect(raw) : null;
  if (norm) {
    for (const [k, v] of Object.entries(norm.params || {})) {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        errors.push(`参数 ${k} 不是有效有限数字`);
      }
    }
    if (norm.params.durationSec != null && Number(norm.params.durationSec) < 0) {
      errors.push('durationSec 不能为负数');
    }
    if (norm.params.ammo != null && Number(norm.params.ammo) <= 0) {
      errors.push('ammo 必须大于 0');
    }
    if (opts.enforceBlackboardTrace && isPlainObject(opts.blackboard) && code !== 'CUSTOM_NOTE') {
      const bbKeys = norm.bbKeys || [];
      if (!bbKeys.length) {
        errors.push('AI 草案原语必须提供可溯源的官表 bbKeys');
      } else {
        const bb = opts.blackboard;
        const missing = bbKeys.filter((k) => !(k in bb));
        if (missing.length) {
          errors.push(`官表 blackboard 不存在所引用的键：${missing.join(', ')}`);
        }
        // Check numeric values against referenced blackboard values
        const bbVals = bbKeys.map((k) => Math.abs(Number(bb[k]))).filter((n) => Number.isFinite(n));
        if (bbVals.length) {
          const checkKeys = ['atkScale', 'atkPct', 'defShredPct', 'defShredFlat', 'resShredPct', 'resShredFlat', 'fragile', 'weaken', 'dmgAmp', 'durationSec', 'amount', 'total', 'ammo', 'spAmount', 'sanctuary', 'undyingSec'];
          for (const ck of checkKeys) {
            if (norm.params[ck] == null || typeof norm.params[ck] !== 'number') continue;
            const v = Math.abs(norm.params[ck]);
            const matched = bbVals.some((bv) => Math.abs(bv - v) <= 1e-3 || Math.abs(bv * 100 - v) <= 1e-2 || Math.abs(bv / 100 - v) <= 1e-4 || Math.abs((1 - bv) - v) <= 1e-3 || Math.abs((bv - 1) - v) <= 1e-3);
            if (!matched) {
              errors.push(`参数 ${ck}=${norm.params[ck]} 无法回溯到官表 blackboard 值 [${bbVals.join(', ')}]`);
            }
          }
        }
      }
    }
  }
  return { valid: errors.length === 0, errors, normalized: norm };
}

module.exports = {
  VALID_SOURCES,
  VALID_RNG_KINDS,
  PRIMITIVE_SPECS,
  CANONICAL_CODES,
  normalizePrimitiveCode,
  getPrimitiveSpec,
  listPrimitiveSpecs,
  normalizePrimitiveEffect,
  normalizeRngRisk,
  validatePrimitiveEffect,
};
