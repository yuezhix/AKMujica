'use strict';
/**
 * Full-Catalog Counter Operator & Synergy Recommender (473+ operators + hotfix overlay).
 *
 * Replaces the legacy 18-preset-only filter in `sandbox_bridge.queryCounterOperators`
 * with multi-dimensional search across all compiled bilingual primitives, enemy
 * immunities, crisis rune profession/position/cost constraints, faction/SP/shred/element
 * synergies, mainstream vs dark-horse grouping, and 50-account guild roster coverage.
 *
 * Zero DOM / zero Electron.
 */

const presets = require('./presets');
const PC = require('./primitive_catalog');

const PROFESSION_ZH = Object.freeze({
  PIONEER: '先锋',
  WARRIOR: '近卫',
  TANK: '重装',
  SNIPER: '狙击',
  CASTER: '术师',
  MEDIC: '医疗',
  SUPPORT: '辅助',
  SPECIAL: '特种',
});

const FACTION_ZH = Object.freeze({
  sui: '岁阵营（大炎）',
  abyssal: '深海猎人',
  laterano: '拉特兰',
  kazimierz: '卡西米尔',
  minos: '米诺斯',
  sargon: '萨尔贡',
  yan: '炎国',
  victoria: '维多利亚',
  ursus: '乌萨斯',
  kjerag: '谢拉格',
  rhine: '莱茵生命',
  blacksteel: '黑钢国际',
  penguin: '企鹅物流',
  babel: '巴别塔',
});

// Semantic query synonym expansion -> primitive codes, statuses, elements, and Chinese tags
const QUERY_SYNONYMS = Object.freeze({
  '破甲': ['破甲', '减防', '真伤', 'debuff_shred', 'defshred'],
  '减防': ['减防', '破甲', 'debuff_shred'],
  '减法抗': ['减法抗', '减抗', '灼燃', 'debuff_shred'],
  '减抗': ['减抗', '减法抗', '脆弱', 'debuff_shred'],
  '脆弱': ['脆弱', '增伤', 'debuff_shred', 'fragile'],
  '虚弱': ['虚弱', 'debuff_shred', 'weaken'],
  '削弱': ['削弱增伤', '减防', '减法抗', '脆弱', '虚弱', 'debuff_shred'],
  '永控': ['永控', '控场', '沉睡', '束缚', '停顿', '晕眩', '冻结', 'control_span'],
  '控场': ['控场', '永控', '晕眩', '沉睡', '束缚', '停顿', '冻结', '浮空', '沉默', 'control_span'],
  '睡眠': ['沉睡', '睡眠', 'sleep'],
  '沉睡': ['沉睡', '睡眠', 'sleep'],
  '束缚': ['束缚', 'root', 'unmove'],
  '停顿': ['停顿', 'sluggish', '减速'],
  '晕眩': ['晕眩', 'stun'],
  '冻结': ['冻结', '寒冷', 'frozen'],
  '沉默': ['沉默', 'silence'],
  '浮空': ['浮空', 'levitate'],
  '跨免疫元素': ['跨免疫元素', '元素损伤', '凋亡', '灼燃', '神经', '侵蚀', 'element_buildup'],
  '元素': ['元素损伤', '跨免疫元素', '凋亡', '灼燃', '神经', '侵蚀', 'element_buildup'],
  '元素损伤': ['元素损伤', '跨免疫元素', '凋亡', '灼燃', '神经', '侵蚀', 'element_buildup'],
  '神经': ['神经', 'nervous', 'element_buildup'],
  '凋亡': ['凋亡', 'necrosis', 'element_buildup'],
  '灼燃': ['灼燃', 'burn', 'element_buildup'],
  '侵蚀': ['侵蚀', 'corrosion', 'element_buildup'],
  '初动产费': ['初动产费', '产费', '回费', 'dp_gain'],
  '产费': ['产费', '初动产费', '回费', 'dp_gain'],
  '回费': ['产费', '初动产费', '回费', 'dp_gain'],
  '技力拐': ['技力拐', '技力充能', 'sp_battery'],
  '技力充能': ['技力充能', '技力拐', 'sp_battery'],
  '充电': ['技力拐', '技力充能', 'sp_battery'],
  '免死': ['免死', '锁血', '免死庇护', 'undying_sanctuary'],
  '锁血': ['锁血', '免死', '免死庇护', 'undying_sanctuary'],
  '庇护': ['庇护', '减伤', '免死庇护', 'undying_sanctuary'],
  '推拉': ['推拉', '力度位移', '推动', '拉动', 'displace_force'],
  '位移': ['推拉', '力度位移', '位移传送', '传送', 'displace_force', 'displace_teleport'],
  '传送': ['传送', '位移传送', 'displace_teleport'],
  '反隐': ['反隐', '反隐视野', '破隐', 'stealth_reveal'],
  '破隐': ['反隐', '反隐视野', '破隐', 'stealth_reveal'],
  '弹药': ['弹药', '弹药制', 'ammo_count'],
  '治疗': ['治疗', '治疗护盾', 'heal_shield'],
  '护盾': ['护盾', '治疗护盾', 'heal_shield'],
  '再部署': ['再部署', '撤退返费', 'redeploy_mod'],
  '快活': ['再部署', 'redeploy_mod', 'executor'],
  '召唤': ['召唤', '召唤物', 'summon_token'],
  '真伤': ['真伤', 'true', 'damage_hit'],
  '光环': ['光环', '光环增益', 'buff_aura'],
  // English legacy aliases (keep backwards compatibility with existing callers/tests!)
  'dp': ['产费', '初动产费', 'dp_gain', 'dp'],
  'dp_gain': ['产费', '初动产费', 'dp_gain'],
  'control': ['控场', '永控', 'control_span'],
  'sleep': ['沉睡', '睡眠', 'sleep'],
  'teleport': ['传送', '位移传送', 'displace_teleport'],
  'element': ['元素损伤', '跨免疫元素', 'element_buildup'],
  'burst': ['爆发', '输出', 'damage_hit'],
  'shred': ['破甲', '减防', '减法抗', '脆弱', 'debuff_shred'],
  'sp_battery': ['技力拐', '技力充能', 'sp_battery'],
  'anti_stealth': ['反隐', '反隐视野', 'stealth_reveal'],
  'stealth_reveal': ['反隐', '反隐视野', 'stealth_reveal'],
  'undying': ['免死', '锁血', '免死庇护', 'undying_sanctuary'],
  'push': ['推拉', '力度位移', '推动', 'displace_force'],
  'pull': ['推拉', '力度位移', '拉动', 'displace_force'],
});

const STATUS_IMMUNITY_MAP = Object.freeze({
  sleep: 'sleep',
  stun: 'stun',
  frozen: 'frozen',
  silence: 'silence',
  levitate: 'levitate',
  attract: 'attract',
  palsy: 'palsy',
  feared: 'feared',
  root: 'groundbound',
});

function expandQueryTokens(rawTags) {
  const expanded = new Set();
  for (const t of (rawTags || [])) {
    const k = String(t || '').trim().toLowerCase();
    if (!k) continue;
    expanded.add(k);
    const canon = PC.normalizePrimitiveCode(k);
    if (canon) {
      expanded.add(canon.toLowerCase());
      const spec = PC.PRIMITIVE_SPECS[canon];
      if (spec) {
        expanded.add(spec.zh.toLowerCase());
        for (const gt of spec.gapTags) expanded.add(gt.toLowerCase());
      }
    }
    const syns = QUERY_SYNONYMS[k];
    if (syns) for (const s of syns) expanded.add(s.toLowerCase());
  }
  return [...expanded];
}

/**
 * Extract active profession/position bans and class cost multipliers from crisis runes.
 */
function parseRuneConstraints(runes) {
  const bannedProfessions = new Set();
  const bannedPositions = new Set();
  const costMulByProfession = {};

  const PROF_MASK_MAP = [
    [1, 'PIONEER'], [2, 'WARRIOR'], [4, 'TANK'], [8, 'SNIPER'],
    [16, 'CASTER'], [32, 'MEDIC'], [64, 'SUPPORT'], [128, 'SPECIAL'],
  ];

  const flatRunes = [];
  for (const r of (runes || [])) {
    if (!r) continue;
    if (r.packedRune && Array.isArray(r.packedRune.runes)) flatRunes.push(...r.packedRune.runes);
    else if (Array.isArray(r.runes)) flatRunes.push(...r.runes);
    else flatRunes.push(r);
  }

  for (const r of flatRunes) {
    const key = String(r.key || '').toLowerCase();
    const bb = {};
    if (Array.isArray(r.blackboard)) {
      for (const item of r.blackboard) if (item && item.key) bb[item.key] = item.valueStr != null ? item.valueStr : item.value;
    } else if (r.blackboard && typeof r.blackboard === 'object') {
      Object.assign(bb, r.blackboard);
    }
    const mask = Number(r.professionMask != null ? r.professionMask : (bb.profession_mask || 0));
    const profs = mask > 0 ? PROF_MASK_MAP.filter(([bit]) => (mask & bit) !== 0).map(([, p]) => p) : [];

    if (key.includes('forbid_char') || key.includes('ban_profession')) {
      for (const p of profs) bannedProfessions.add(p);
    }
    if (key.includes('char_cost_mul') || key.includes('cbuff_cost_mul')) {
      const mul = Number(bb.cost || bb.scale || bb.value || 1);
      if (mul > 1) {
        const targets = profs.length ? profs : PROF_MASK_MAP.map(([, p]) => p);
        for (const p of targets) costMulByProfession[p] = (costMulByProfession[p] || 1) * mul;
      }
    }
    if (key.includes('forbid_ranged') || (key.includes('forbid_buildable') && Number(bb.buildable_mask) === 2)) {
      bannedPositions.add('RANGED');
    }
    if (key.includes('forbid_melee') || (key.includes('forbid_buildable') && Number(bb.buildable_mask) === 1)) {
      bannedPositions.add('MELEE');
    }
  }
  return { bannedProfessions, bannedPositions, costMulByProfession };
}

/**
 * Build an indexed searchable catalog from:
 *   - clientDb (`listOperators` + `listAllOperatorPrimitives`)
 *   - hotfix `customOperators` & `customPrimitives`
 *   - built-in 18 preset cards (always included, even in unit tests without clientDb)
 */
function buildOperatorCatalogIndex(catalogCtx) {
  const ctx = catalogCtx || {};
  const byChar = new Map();

  // 1. Seed from clientDb (all 473 operators + 2,593 compiled bilingual primitives)
  if (ctx.clientDb && typeof ctx.clientDb.listOperators === 'function') {
    const ops = ctx.clientDb.listOperators();
    const primsByChar = new Map();
    if (typeof ctx.clientDb.listAllOperatorPrimitives === 'function') {
      for (const p of ctx.clientDb.listAllOperatorPrimitives()) {
        if (!primsByChar.has(p.charId)) primsByChar.set(p.charId, []);
        primsByChar.get(p.charId).push(p);
      }
    }
    for (const op of ops) {
      if (op.isNotObtainable && op.rarity <= 1) continue;
      byChar.set(op.charId, {
        charId: op.charId,
        nameZh: op.nameZh || op.charId,
        profession: String(op.profession || 'WARRIOR').toUpperCase(),
        subProfessionId: op.subProfessionId || '',
        rarity: Number(op.rarity || 5),
        position: String(op.position || 'MELEE').toUpperCase(),
        baseTags: Array.isArray(op.tags) ? op.tags.slice() : [],
        factions: {},
        primitives: primsByChar.get(op.charId) || [],
        presetCard: null,
        isHotfix: false,
        cost: null,
      });
    }
  }

  // 2. Merge hotfix customOperators & customPrimitives overlay
  const customOps = ctx.customOperators || {};
  for (const raw of (Array.isArray(customOps) ? customOps : Object.values(customOps))) {
    if (!raw || !(raw.charId || raw.char_id)) continue;
    const cid = raw.charId || raw.char_id;
    const prev = byChar.get(cid);
    const merged = {
      charId: cid,
      nameZh: raw.nameZh || raw.name_zh || (prev && prev.nameZh) || cid,
      profession: String(raw.profession || (prev && prev.profession) || 'WARRIOR').toUpperCase(),
      subProfessionId: raw.subProfessionId || raw.sub_profession_id || (prev && prev.subProfessionId) || '',
      rarity: Number(raw.rarity != null ? raw.rarity : (prev ? prev.rarity : 6)),
      position: String(raw.position || (prev && prev.position) || 'MELEE').toUpperCase(),
      baseTags: Array.isArray(raw.tags) ? raw.tags.slice() : (prev ? prev.baseTags : []),
      factions: raw.factions || (prev && prev.factions) || {},
      primitives: Array.isArray(raw.primitives) ? raw.primitives.map((p) => PC.normalizePrimitiveEffect(p)).filter(Boolean) : (prev ? prev.primitives : []),
      presetCard: prev ? prev.presetCard : null,
      isHotfix: true,
      cost: (raw.base && raw.base.cost) || (prev && prev.cost) || null,
    };
    byChar.set(cid, merged);
  }

  const customPrims = ctx.customPrimitives || {};
  for (const [cid, entry] of Object.entries(customPrims)) {
    const rec = byChar.get(cid);
    if (!rec) continue;
    const arr = Array.isArray(entry) ? entry : (Array.isArray(entry && entry.primitives) ? entry.primitives : []);
    const norms = arr.map((p) => PC.normalizePrimitiveEffect(p)).filter(Boolean);
    if (norms.length) rec.primitives = rec.primitives.concat(norms);
  }

  // 3. Merge built-in preset cards (enriching tags, factions, cost, requiresNotImmune)
  for (const pInfo of presets.listPresets()) {
    const card = presets.getPreset(pInfo.presetId);
    if (!card) continue;
    const cid = card.charId || card.presetId;
    const rec = byChar.get(cid) || {
      charId: cid,
      nameZh: card.nameZh || cid,
      profession: String(card.profession || 'WARRIOR').toUpperCase(),
      subProfessionId: card.subProfessionId || '',
      rarity: Number(card.rarity || 6),
      position: String(card.position || 'MELEE').toUpperCase(),
      baseTags: [],
      factions: {},
      primitives: [],
      presetCard: null,
      isHotfix: false,
      cost: null,
    };
    rec.presetCard = card;
    rec.factions = Object.assign({}, rec.factions, card.factions || {});
    rec.cost = card.base && card.base.cost != null ? card.base.cost : rec.cost;
    rec.baseTags = [...new Set(rec.baseTags.concat(card.tags || []))];
    // Synthesize normalized primitives from preset skills if DB primitives were absent
    if (!rec.primitives.length && card.skills) {
      for (const [sIdx, sk] of Object.entries(card.skills)) {
        for (const ef of (sk.effects || [])) {
          const norm = PC.normalizePrimitiveEffect(Object.assign({ scope: 'skill', scopeId: sk.skillId || `s${sIdx}`, skillIndex: Number(sIdx) }, ef));
          if (norm) rec.primitives.push(norm);
        }
      }
    }
    byChar.set(cid, rec);
  }

  return [...byChar.values()];
}

function summarizeOperatorOwnership(charId, accounts) {
  if (!Array.isArray(accounts) || !accounts.length) return null;
  const owners = [];
  let maxPotCount = 0;
  let e2Count = 0;
  for (const acc of accounts) {
    const owned = acc && acc.operators && acc.operators[charId];
    if (!owned) continue;
    const pot = Number(owned.potential || 1);
    const elite = Number(owned.elite != null ? owned.elite : 2);
    if (pot >= 6) maxPotCount++;
    if (elite >= 2) e2Count++;
    owners.push({ acc: acc.accountId, pot, e: elite, sLv: owned.skillLevel || 7 });
  }
  return {
    ownerCount: owners.length,
    totalAccounts: accounts.length,
    e2Count,
    maxPotCount,
    owners: owners.slice(0, 6),
    ownersTruncated: owners.length > 6,
  };
}

function buildSynergyHints(candidates, currentSquad, catalog) {
  const hints = [];
  const squadIds = new Set((currentSquad || []).map((o) => o.charId || o.presetId || o.unitId).filter(Boolean));
  const byChar = new Map(catalog.map((c) => [c.charId, c]));
  const combined = [...new Set([...squadIds, ...candidates.slice(0, 12).map((c) => c.charId)])]
    .map((id) => byChar.get(id))
    .filter(Boolean);

  // 1. Faction synergy clusters (e.g. 岁阵营 / 深海猎人)
  const factionGroups = new Map();
  for (const op of combined) {
    const fid = (op.factions && (op.factions.groupId || op.factions.nationId)) || null;
    if (!fid) continue;
    if (!factionGroups.has(fid)) factionGroups.set(fid, []);
    factionGroups.get(fid).push(op);
  }
  for (const [fid, members] of factionGroups.entries()) {
    if (members.length >= 2) {
      hints.push({
        kind: 'faction',
        titleZh: `${FACTION_ZH[fid] || fid}阵营协同`,
        operators: members.slice(0, 5).map((m) => ({ charId: m.charId, nameZh: m.nameZh })),
        reasonZh: `队伍与候选中已有 ${members.length} 名同阵营干员，可触发阵营攻速/攻击/回技光环`,
      });
    }
  }

  // 2. SP Battery synergy (when squad/candidates need fast SP or contain Vanguard + Charger/Battery)
  const batteries = catalog
    .filter((op) => op.primitives.some((p) => p.primitive === 'SP_BATTERY' && p.params && p.params.targetScope === 'allies'))
    .slice(0, 4);
  if (batteries.length) {
    hints.push({
      kind: 'sp_battery',
      titleZh: '技力回转体系（技力拐）',
      operators: batteries.map((m) => ({ charId: m.charId, nameZh: m.nameZh })),
      reasonZh: '高难压缩回转或初动卡帧时，可搭配友方技力充能/初动技力拐提前关键爆发轴',
    });
  }

  // 3. Shred / Multiplier pairing (Physical shred / Arts shred / Fragile)
  const shredOps = candidates.filter((c) => c.matchedPrimitives.includes('DEBUFF_SHRED') || c.matchedPrimitives.includes('ELEMENT_BUILDUP'));
  if (shredOps.length) {
    hints.push({
      kind: 'multiplier',
      titleZh: '破甲 / 减抗 / 脆弱乘区联动',
      operators: shredOps.slice(0, 4).map((m) => ({ charId: m.charId, nameZh: m.name })),
      reasonZh: '脆弱与减防/减法抗独立乘算，面对高甲/高抗合约词条收益高于单纯堆叠攻击倍率',
    });
  }

  // 4. Element stack synergy
  const elemMap = new Map();
  for (const c of candidates) {
    for (const pr of (c.primitives || [])) {
      if (pr.primitive === 'ELEMENT_BUILDUP' && pr.params && pr.params.element) {
        const el = String(pr.params.element).toUpperCase();
        if (!elemMap.has(el)) elemMap.set(el, []);
        if (!elemMap.get(el).some((x) => x.charId === c.charId)) elemMap.get(el).push(c);
      }
    }
  }
  const elZh = { NECROSIS: '凋亡', BURN: '灼燃', NERVOUS: '神经', CORROSION: '侵蚀', BLAST: '爆裂' };
  for (const [el, list] of elemMap.entries()) {
    if (list.length >= 2) {
      hints.push({
        kind: 'element',
        titleZh: `${elZh[el] || el}元素共振叠条`,
        operators: list.slice(0, 4).map((m) => ({ charId: m.charId, nameZh: m.name })),
        reasonZh: `多名${elZh[el] || el}损伤手协同可在 Boss 2000 阈值下高速爆条，绕过传统高护甲/免控`,
      });
    }
  }

  return hints.slice(0, 6);
}

function queryCounterOperatorsFull(args, catalogCtx) {
  const a = args || {};
  const rawTags = Array.isArray(a.tags) ? a.tags : (a.tag ? [a.tag] : []);
  const queryTokens = expandQueryTokens(rawTags);
  const exclImm = new Set((a.excludeImmunities || []).map((t) => String(t).toLowerCase().replace(/immune$/, '')));
  const runeLimits = parseRuneConstraints(a.activeRunes || (catalogCtx && catalogCtx.activeRunes) || []);

  const bannedProfessions = new Set([
    ...runeLimits.bannedProfessions,
    ...((a.bannedProfessions || []).map((p) => String(p).toUpperCase())),
  ]);
  const bannedPositions = new Set([
    ...runeLimits.bannedPositions,
    ...((a.bannedPositions || []).map((p) => String(p).toUpperCase())),
  ]);
  const excludeRngRisk = Boolean(a.excludeRngRisk);
  const maxCost = Number.isFinite(Number(a.maxCost)) ? Number(a.maxCost) : Infinity;
  const limit = Math.max(1, Math.min(60, Number(a.limit || 24)));
  const accounts = (a.useGuildAccountPool && catalogCtx && catalogCtx.accountPool && catalogCtx.accountPool.accounts) || [];

  const catalog = buildOperatorCatalogIndex(catalogCtx);
  const rows = [];

  for (const op of catalog) {
    if (bannedProfessions.has(op.profession)) continue;
    if (bannedPositions.has(op.position)) continue;

    const costMul = runeLimits.costMulByProfession[op.profession] || 1;
    const estCost = op.cost != null ? Math.round(op.cost * costMul) : null;
    if (estCost != null && estCost > maxCost) continue;

    // Immunity check on preset card metadata
    if (op.presetCard && Array.isArray(op.presetCard.requiresNotImmune)) {
      const blocked = op.presetCard.requiresNotImmune.some((s) => exclImm.has(String(s).toLowerCase()));
      if (blocked) continue;
    }

    // Filter usable primitives against enemy immunities & RNG preference
    const usablePrims = [];
    let blockedByImmunityCount = 0;
    for (const pr of op.primitives) {
      if (pr.primitive === 'CONTROL_SPAN' && (pr.params.side || 'enemy') === 'enemy') {
        const immKey = STATUS_IMMUNITY_MAP[String(pr.params.status || '').toLowerCase()] || String(pr.params.status || '').toLowerCase();
        if (exclImm.has(immKey)) { blockedByImmunityCount++; continue; }
      }
      if ((pr.primitive === 'DISPLACE_TELEPORT' || pr.primitive === 'DISPLACE_FORCE') && exclImm.has('teleport')) {
        blockedByImmunityCount++;
        continue;
      }
      if (excludeRngRisk && pr.rngRisk) continue;
      usablePrims.push(pr);
    }

    // Build searchable token bag per operator
    const opTagSet = new Set();
    for (const t of op.baseTags) opTagSet.add(String(t).toLowerCase());
    opTagSet.add(op.profession.toLowerCase());
    opTagSet.add((PROFESSION_ZH[op.profession] || '').toLowerCase());
    if (op.subProfessionId) opTagSet.add(op.subProfessionId.toLowerCase());
    for (const pr of usablePrims) {
      opTagSet.add(pr.primitive.toLowerCase());
      opTagSet.add(String(pr.primitiveZh || '').toLowerCase());
      for (const tg of (pr.tags || [])) opTagSet.add(String(tg).toLowerCase());
      if (pr.params && pr.params.status) opTagSet.add(String(pr.params.status).toLowerCase());
      if (pr.params && pr.params.element) opTagSet.add(String(pr.params.element).toLowerCase());
    }

    const matchedPrims = [];
    const matchedTags = new Set();
    if (queryTokens.length) {
      for (const pr of usablePrims) {
        const hay = [
          pr.primitive, pr.primitiveZh, pr.labelZh, pr.summaryZh,
          ...(pr.tags || []),
          pr.params && pr.params.status,
          pr.params && pr.params.element,
        ].filter(Boolean).join(' ').toLowerCase();
        if (queryTokens.some((q) => hay.includes(q))) {
          matchedPrims.push(pr);
          matchedTags.add(pr.primitiveZh);
        }
      }
      for (const t of op.baseTags) {
        const tl = String(t).toLowerCase();
        if (queryTokens.some((q) => tl === q || tl.includes(q))) matchedTags.add(String(t));
      }
      if (queryTokens.includes(op.subProfessionId.toLowerCase())) matchedTags.add(op.subProfessionId);
      if (!matchedPrims.length && !matchedTags.size) continue;
      // If user explicitly queried control/teleport and ALL matching primitives were blocked by immunity, exclude
      if (!matchedPrims.length && blockedByImmunityCount > 0 && !op.presetCard) continue;
    } else {
      matchedPrims.push(...usablePrims.filter((p) => p.primitive !== 'CUSTOM_NOTE').slice(0, 3));
      for (const p of matchedPrims) matchedTags.add(p.primitiveZh);
    }

    const bestSkillPrim = matchedPrims.find((p) => p.scope === 'skill' && p.skillIndex > 0);
    const hasRngRisk = matchedPrims.some((p) => Boolean(p.rngRisk));
    const isDarkHorse = !op.presetCard && (op.rarity <= 5 || op.isHotfix || matchedPrims.some((p) => ['STEALTH_REVEAL', 'DISPLACE_FORCE', 'UNDYING_SANCTUARY', 'REDEPLOY_MOD', 'SP_BATTERY', 'DEBUFF_SHRED'].includes(p.primitive) && op.rarity <= 5));
    const ownership = a.useGuildAccountPool ? summarizeOperatorOwnership(op.charId, accounts) : null;

    // Relevance score: exact primitive match weight + non-RNG determinism bonus + guild ownership + cost efficiency
    let score = matchedPrims.filter((p) => p.primitive !== 'CUSTOM_NOTE').length * 14
      + matchedTags.size * 6
      + (op.presetCard ? 8 : 0)
      + (op.isHotfix ? 10 : 0)
      + (hasRngRisk ? -6 : 4)
      - (costMul > 1 ? 8 : 0);
    if (ownership) score += Math.min(12, ownership.ownerCount * 0.4);

    const whyDarkHorseZh = isDarkHorse
      ? `${op.rarity}★ ${PROFESSION_ZH[op.profession] || op.profession}低星/冷门对策：${matchedPrims.slice(0, 2).map((p) => p.labelZh).join('；') || [...matchedTags].join('、')}`
      : null;

    const row = {
      charId: op.charId,
      presetId: op.presetCard ? op.presetCard.presetId : op.charId,
      name: op.nameZh,
      rarity: op.rarity,
      prof: op.profession,
      profZh: PROFESSION_ZH[op.profession] || op.profession,
      position: op.position,
      positionZh: op.position === 'RANGED' ? '高台' : '地面',
      cost: estCost,
      costMultiplied: costMul > 1 ? costMul : undefined,
      s: bestSkillPrim ? bestSkillPrim.skillIndex : (op.presetCard ? op.presetCard.defaultSkillIndex : 2),
      tags: [...matchedTags].slice(0, 6),
      matchedPrimitives: [...new Set(matchedPrims.map((p) => p.primitive))],
      primitives: matchedPrims.slice(0, 4).map((p) => ({
        scope: p.scope,
        skillIndex: p.skillIndex,
        primitive: p.primitive,
        primitiveZh: p.primitiveZh,
        labelZh: p.labelZh,
        source: p.source,
        rngRisk: p.rngRisk || null,
      })),
      hasRngRisk,
      isHotfix: op.isHotfix || undefined,
      isDarkHorse,
      whyDarkHorseZh,
      _score: Math.round(score * 10) / 10,
    };
    if (ownership) {
      row.ownerCount = ownership.ownerCount;
      row.e2Count = ownership.e2Count;
      row.maxPotCount = ownership.maxPotCount;
      row.owners = ownership.owners;
      if (ownership.ownersTruncated) row.ownersTruncated = true;
    }
    rows.push(row);
  }

  rows.sort((x, y) => (y._score - x._score) || ((y.ownerCount || 0) - (x.ownerCount || 0)) || (y.rarity - x.rarity));

  const mainstream = rows.filter((r) => !r.isDarkHorse).slice(0, Math.ceil(limit * 0.65));
  const darkHorses = rows.filter((r) => r.isDarkHorse).slice(0, Math.max(4, Math.floor(limit * 0.45)));
  const combinedTop = rows.slice(0, limit);
  const synergies = buildSynergyHints(combinedTop, a.currentSquad || (catalogCtx && catalogCtx.currentSquad) || [], catalog);

  return {
    catalogSize: catalog.length,
    count: rows.length,
    excluded: [...exclImm],
    bannedProfessions: [...bannedProfessions],
    bannedPositions: [...bannedPositions],
    operators: combinedTop,
    groups: {
      mainstream,
      darkHorses,
    },
    synergies,
  };
}

module.exports = {
  queryCounterOperatorsFull,
  buildOperatorCatalogIndex,
  parseRuneConstraints,
  expandQueryTokens,
  PROFESSION_ZH,
};
