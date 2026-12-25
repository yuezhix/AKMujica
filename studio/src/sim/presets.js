'use strict';
/**
 * Built-in parameterized operator preset cards (18 high-frequency CC operators).
 *
 * Each card is a plain, editable JSON document (schemaVersion 1) so strategists
 * can tweak trigger parameters in the UI and ship them inside `.akpack` files.
 * Base numbers are E2 max-level values from akmujica.db (80.4.0); skill data is
 * M3 (skill level 10). Use stat_solver.resolveOperatorStats with the real DB
 * record for exact non-max builds; cards are the fast path for planning.
 *
 * Card schema:
 * {
 *   schemaVersion, presetId, charId, nameZh, profession, subProfessionId, rarity, position,
 *   factions: { nationId, groupId, teamId }, tags: [],
 *   base: { elite, level, maxHp, atk, def, magicResistance, cost, blockCnt, baseAttackTime, attackSpeed, respawnTime },
 *   trustBonus: { maxHp, atk, def },
 *   potentials: [{ potential: 2..6, cost?, atk?, maxHp?, def?, attackSpeed?, respawnTime?, talentUp? }],
 *   combat: { rangeTiles, damageType, windupFrames, baselineAspd, canAttackSleeping, attackMode, elementOnHit,
 *             dpOnKill, fullRefundOnRetreat, sleepDotAtkScale, auras, liberator, trait },
 *   requiresNotImmune: [status...],   // statuses the card's key primitives depend on
 *   defaultSkillIndex,
 *   skills: { '<index>': { skillId, name, spType, skillType, spInit, spCost, durationSec, maxChargeTime,
 *             isPermanent?, isPowerStrike?, strikeCount?, manualCancel?, spLockoutFrames?, blackboard, mods, effects } }
 * }
 */

const T = 'INCREASE_WITH_TIME', A = 'INCREASE_WHEN_ATTACK', D = 'INCREASE_WHEN_TAKEN_DAMAGE', DEP = 'ON_DEPLOY';

function pots(list) {
  // list of 5 descriptors for potentials 2..6
  return list.map((d, i) => Object.assign({ potential: i + 2 }, d));
}

const BUILTIN_CARDS = [
  {
    presetId: 'char_1042_phatm2', charId: 'char_1042_phatm2', nameZh: '酒神', profession: 'SUPPORT', subProfessionId: 'ritualist', rarity: 6, position: 'RANGED',
    factions: { nationId: 'victoria', groupId: null, teamId: null },
    tags: ['element:nervous', 'burst', 'power-strike', 'permanent', 'sluggish', 'decoy-token'],
    base: { maxHp: 1200, atk: 490, def: 104, magicResistance: 15, cost: 16, blockCnt: 1, baseAttackTime: 1.6, respawnTime: 70 },
    trustBonus: { maxHp: 300, atk: 40 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { atk: 23 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 3, damageType: 'ARTS', windupFrames: 12, elementOnHit: { element: 'NERVOUS', atkRatio: 0.25 } },
    requiresNotImmune: ['palsy'],
    defaultSkillIndex: 1,
    skills: {
      1: { skillId: 'skchr_phatm2_1', name: '暗夜回声', spType: A, skillType: 'AUTO', spInit: 2, spCost: 2, durationSec: -1, maxChargeTime: 1, isPowerStrike: true, strikeCount: 1,
        blackboard: { atk_scale: 1.5, ep_damage_scale: 1.8, unmove: 3, times: 2 }, mods: { atkScale: 1.5 * 2, elementScale: 1.8 * 2 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'root', durationSec: 3, on: 'strike' }] },
      2: { skillId: 'skchr_phatm2_2', name: '群体性谵妄', spType: T, skillType: 'AUTO', spInit: 0, spCost: 25, durationSec: -1, maxChargeTime: 1, isPermanent: true,
        blackboard: { atk_scale: 1.5, ep_damage_ratio_token: 0.25, sluggish: 6, attack_speed: 35, max_target: 4 }, mods: { aspd: 35, maxTargets: 4, atkScale: 1.5 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 6, on: 'hit' }, { primitive: 'ELEMENT_BUILDUP', element: 'NERVOUS', atkRatio: 0.25, on: 'hit' }] },
      3: { skillId: 'skchr_phatm2_3', name: '空剧场', spType: T, skillType: 'MANUAL', spInit: 30, spCost: 40, durationSec: 30, maxChargeTime: 1,
        blackboard: { atk: 1.25, ep_damage_ratio: 0.1 }, mods: { atkPct: 1.25 },
        effects: [{ primitive: 'ELEMENT_BUILDUP', element: 'NERVOUS', atkRatio: 0.1, on: 'hit' }] }
    }
  },
  {
    presetId: 'char_4056_titi', charId: 'char_4056_titi', nameZh: '缇缇', profession: 'MEDIC', subProfessionId: 'incantationmedic', rarity: 6, position: 'RANGED',
    factions: { nationId: 'sargon', groupId: null, teamId: null },
    tags: ['sleep', 'friendly-sleep', 'perma-control', 'aura-aspd', 'manual-cancel'],
    base: { maxHp: 1405, atk: 548, def: 117, magicResistance: 20, cost: 17, blockCnt: 1, baseAttackTime: 1.6, respawnTime: 70 },
    trustBonus: { maxHp: 200, atk: 50 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { atk: 26 }, { cost: -1 }, { talentUp: 2 }]),
    combat: { rangeTiles: 3, damageType: 'ARTS', windupFrames: 10, canAttackSleeping: true, sleepDotAtkScale: 0.34,
      auras: [{ kind: 'FACTION_ASPD', attackSpeed: 24, nationIds: ['minos', 'sargon'] }] },
    requiresNotImmune: ['sleep'],
    defaultSkillIndex: 2,
    skills: {
      1: { skillId: 'skchr_titi_1', name: '缓蚀', spType: T, skillType: 'MANUAL', spInit: 18, spCost: 40, durationSec: 17, maxChargeTime: 1,
        blackboard: { 'attack@sleep': 3, 'attack@prob': 0.5, atk: 1 }, mods: { atkPct: 1 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sleep', durationSec: 3, on: 'everyNthHit', n: 2 }] },
      2: { skillId: 'skchr_titi_2', name: '封护', spType: T, skillType: 'MANUAL', spInit: 15, spCost: 20, durationSec: 15, maxChargeTime: 1, manualCancel: true,
        blackboard: { talent_scale: 3.3, atk: 1.8 }, mods: { atkPct: 1.8 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'friendly', status: 'sleep', tiedToSkill: true, radius: 3, on: 'activate' }] },
      3: { skillId: 'skchr_titi_3', name: '旧日绽放', spType: T, skillType: 'MANUAL', spInit: 28, spCost: 37, durationSec: 25, maxChargeTime: 1,
        blackboard: { atk: 1.8, 'attack@max_target': 2, 'attack@sleep': 5 }, mods: { atkPct: 1.8, maxTargets: 2 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sleep', durationSec: 5, on: 'hit' }] }
    }
  },
  {
    presetId: 'char_1043_leizi2', charId: 'char_1043_leizi2', nameZh: '司霆惊蛰', profession: 'WARRIOR', subProfessionId: 'librator', rarity: 6, position: 'MELEE',
    factions: { nationId: 'yan', groupId: null, teamId: null },
    tags: ['multi-charge', 'liberator', 'burst', 'stun'],
    base: { maxHp: 3863, atk: 360, def: 491, magicResistance: 15, cost: 12, blockCnt: 3, baseAttackTime: 1.2, respawnTime: 70 },
    trustBonus: { maxHp: 360, atk: 30 },
    potentials: pots([{ cost: -1 }, { talentUp: 2 }, { atk: 29 }, { talentUp: 1 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'ARTS', windupFrames: 8, liberator: true, trait: { atk: 2, mid_stack_cnt: 20, max_stack_cnt: 40 } },
    requiresNotImmune: [],
    defaultSkillIndex: 1,
    skills: {
      1: { skillId: 'skchr_leizi2_1', name: '浩气长存', spType: T, skillType: 'MANUAL', spInit: 17, spCost: 11, durationSec: -1, maxChargeTime: 3,
        blackboard: { 'attack@atk_scale_s1': 3.55 }, mods: {},
        effects: [{ primitive: 'DAMAGE_HIT', atkScale: 3.55, maxTargets: 1, radius: 1.5, on: 'activate', stunSec: 0.5 }] },
      2: { skillId: 'skchr_leizi2_2', name: '正霆摄威', spType: T, skillType: 'MANUAL', spInit: 22, spCost: 43, durationSec: 36, maxChargeTime: 1,
        blackboard: { 'attack@atk_scale_s2': 1.5, 'attack@max_target_s2': 4 }, mods: { atkScale: 1.5, maxTargets: 4 }, effects: [] },
      3: { skillId: 'skchr_leizi2_3', name: '天地通明', spType: T, skillType: 'MANUAL', spInit: 21, spCost: 36, durationSec: 24, maxChargeTime: 1,
        blackboard: { 'attack@atk_scale_s3': 3, base_attack_time: 1.7 }, mods: { atkScale: 3, batOverride: 1.7, maxTargets: 3 }, effects: [] }
    }
  },
  {
    presetId: 'char_2025_shu', charId: 'char_2025_shu', nameZh: '黍', profession: 'TANK', subProfessionId: 'guardian', rarity: 6, position: 'MELEE',
    factions: { nationId: 'yan', groupId: 'sui', teamId: null },
    tags: ['teleport', 'perma-control', 'sow-return', 'heal', 'aura-aspd', 'sui'],
    base: { maxHp: 3213, atk: 479, def: 602, magicResistance: 10, cost: 22, blockCnt: 3, baseAttackTime: 1.2, respawnTime: 70 },
    trustBonus: { atk: 50, def: 60 },
    potentials: pots([{ cost: -1 }, { maxHp: 200 }, { atk: 25 }, { talentUp: 1 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 9,
      auras: [{ kind: 'SHU_T2', attackSpeed: 12, atk: 0.12, maxHp: 0.12, sp: 1, intervalSec: 4, groupId: 'sui', minSameProfession: 3, minDistinct: 3, minGroupInSquad: 4 }] },
    requiresNotImmune: ['teleport'],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_shu_1', name: '化被草木', spType: T, skillType: 'AUTO', spInit: 0, spCost: 4, durationSec: 0, maxChargeTime: 3, isPowerStrike: true,
        blackboard: { heal_scale: 1.8, ct: 3 }, mods: {}, effects: [] },
      2: { skillId: 'skchr_shu_2', name: '嘉禾盈仓', spType: T, skillType: 'MANUAL', spInit: 20, spCost: 25, durationSec: 25, maxChargeTime: 1,
        blackboard: { atk: 1.2, block_cnt: 1, base_attack_time: 1.3 }, mods: { atkPct: 1.2, blockDelta: 1, noAttack: true }, effects: [] },
      3: { skillId: 'skchr_shu_3', name: '离离枯荣', spType: T, skillType: 'MANUAL', spInit: 30, spCost: 45, durationSec: 30, maxChargeTime: 1,
        blackboard: { atk: 0.5, e_atk: 0.25, e_attack_speed: 25, max_distance: 2 }, mods: { atkPct: 0.5 },
        effects: [{ primitive: 'DISPLACE_TELEPORT', mode: 'SOW_RETURN', maxDistance: 2.0, occupiedAtkPct: 0.25, occupiedAspd: 25, on: 'activate' }] }
    }
  },
  {
    presetId: 'char_2026_yu', charId: 'char_2026_yu', nameZh: '余', profession: 'TANK', subProfessionId: 'primprotector', rarity: 6, position: 'MELEE',
    factions: { nationId: 'yan', groupId: 'sui', teamId: null },
    tags: ['teleport', 'pull', 'element:burn', 'taunt', 'hit-recovery', 'sui'],
    base: { maxHp: 3333, atk: 685, def: 577, magicResistance: 10, cost: 26, blockCnt: 3, baseAttackTime: 1.6, respawnTime: 70 },
    trustBonus: { maxHp: 300, atk: 30, def: 30 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { maxHp: 270 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 12 },
    requiresNotImmune: ['teleport'],
    defaultSkillIndex: 2,
    skills: {
      1: { skillId: 'skchr_yu_1', name: '今日做东', spType: D, skillType: 'MANUAL', spInit: 0, spCost: 16, durationSec: 30, maxChargeTime: 1,
        blackboard: { max_hp: 0.7, def: 0.7, ep_damage_ratio: 0.5, taunt_level: 1 }, mods: {},
        effects: [{ primitive: 'ELEMENT_BUILDUP', element: 'BURN', atkRatio: 0.5, on: 'hit' }] },
      2: { skillId: 'skchr_yu_2', name: '厚礼上宾', spType: T, skillType: 'MANUAL', spInit: 20, spCost: 26, durationSec: 20, maxChargeTime: 1,
        blackboard: { max_hp: 1.6, atk: 2.9, atk_scale: 1, block_cnt: 2 }, mods: { atkPct: 2.9, blockDelta: 2 },
        effects: [{ primitive: 'DISPLACE_TELEPORT', mode: 'PULL_TO_SELF', radius: 1, on: 'activate' }] },
      3: { skillId: 'skchr_yu_3', name: '灶里乾坤', spType: T, skillType: 'MANUAL', spInit: 42, spCost: 55, durationSec: 45, maxChargeTime: 1,
        blackboard: { max_hp: 1.1, atk: 1.1, def: 1.1, ep_damage_ratio: 0.1 }, mods: { atkPct: 1.1 },
        effects: [{ primitive: 'ELEMENT_BUILDUP', element: 'BURN', atkRatio: 0.1, on: 'hit' }] }
    }
  },
  {
    presetId: 'char_1035_wisdel', charId: 'char_1035_wisdel', nameZh: '维什戴尔', profession: 'SNIPER', subProfessionId: 'bombarder', rarity: 6, position: 'RANGED',
    factions: { nationId: null, groupId: 'babel', teamId: null },
    tags: ['burst', 'aoe', 'power-strike', 'stun'],
    base: { maxHp: 1888, atk: 687, def: 256, magicResistance: 15, cost: 25, blockCnt: 1, baseAttackTime: 2.1, respawnTime: 70 },
    trustBonus: { atk: 90 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { atk: 32 }, { talentUp: 1 }, { cost: -1 }]),
    combat: { rangeTiles: 4.5, damageType: 'PHYSICAL', windupFrames: 18 },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_wisdel_1', name: '定点清算', spType: A, skillType: 'AUTO', spInit: 0, spCost: 2, durationSec: 0, maxChargeTime: 1, isPowerStrike: true,
        blackboard: { append_atk_scale: 1.2, stun_duration: 1.5 }, mods: { atkScale: 2.2 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'stun', durationSec: 1.5, on: 'strike' }] },
      2: { skillId: 'skchr_wisdel_2', name: '饱和复仇', spType: T, skillType: 'MANUAL', spInit: 15, spCost: 25, durationSec: 25, maxChargeTime: 1,
        blackboard: { base_attack_time: -0.7, atk: 0.35 }, mods: { atkPct: 0.35, batDelta: -0.7 }, effects: [] },
      3: { skillId: 'skchr_wisdel_3', name: '爆裂黎明', spType: T, skillType: 'MANUAL', spInit: 40, spCost: 50, durationSec: -1, maxChargeTime: 1, isPowerStrike: true, strikeCount: 2,
        blackboard: { atk: 1.8, max_cnt: 2, base_attack_time: 2.9, 'attack@atk_scale_3': 2.2 }, mods: { strikeAtkPct: 1.8, atkScale: 2.2 }, effects: [] }
    }
  },
  {
    presetId: 'char_4133_logos', charId: 'char_4133_logos', nameZh: '逻各斯', profession: 'CASTER', subProfessionId: 'corecaster', rarity: 6, position: 'RANGED',
    factions: { nationId: 'rhodes', groupId: 'elite', teamId: null },
    tags: ['element:necrosis', 'burst', 'res-shred', 'permanent'],
    base: { maxHp: 1663, atk: 671, def: 119, magicResistance: 20, cost: 21, blockCnt: 1, baseAttackTime: 1.6, respawnTime: 70 },
    trustBonus: { atk: 90 },
    potentials: pots([{ cost: -1 }, { talentUp: 2 }, { atk: 27 }, { talentUp: 1 }, { cost: -1 }]),
    combat: { rangeTiles: 3.5, damageType: 'ARTS', windupFrames: 14, elementOnHit: { element: 'NECROSIS', atkRatio: 0.1 } },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_logos_1', name: '殁亡', spType: T, skillType: 'AUTO', spInit: 0, spCost: 60, durationSec: -1, maxChargeTime: 1, isPermanent: true,
        blackboard: { atk: 1, 'attack@kill_atk_scale': 1.5 }, mods: { atkPct: 1 }, effects: [] },
      2: { skillId: 'skchr_logos_2', name: '提喻', spType: T, skillType: 'MANUAL', spInit: 20, spCost: 30, durationSec: 20, maxChargeTime: 1,
        blackboard: { magic_resistance: 70, 'attack@atk_scale_base': 0.75 }, mods: { atkScale: 0.75 }, effects: [] },
      3: { skillId: 'skchr_logos_3', name: '延异视阈', spType: T, skillType: 'MANUAL', spInit: 30, spCost: 45, durationSec: 30, maxChargeTime: 1,
        blackboard: { atk: 3, 'attack@max_target': 4 }, mods: { atkPct: 3, maxTargets: 4 },
        effects: [{ primitive: 'ELEMENT_BUILDUP', element: 'NECROSIS', atkRatio: 0.15, on: 'hit' }] }
    }
  },
  {
    presetId: 'char_4064_mlynar', charId: 'char_4064_mlynar', nameZh: '玛恩纳', profession: 'WARRIOR', subProfessionId: 'librator', rarity: 6, position: 'MELEE',
    factions: { nationId: 'kazimierz', groupId: null, teamId: null },
    tags: ['liberator', 'burst', 'aoe'],
    base: { maxHp: 3906, atk: 355, def: 502, magicResistance: 15, cost: 12, blockCnt: 3, baseAttackTime: 1.2, respawnTime: 70 },
    trustBonus: { maxHp: 360, atk: 30 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { atk: 25 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 8, liberator: true, trait: { atk: 2, mid_stack_cnt: 20, max_stack_cnt: 40 } },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_mlynar_1', name: '未声张的怒火', spType: T, skillType: 'MANUAL', spInit: 15, spCost: 30, durationSec: 30, maxChargeTime: 1, blackboard: { 'attack@atk_scale': 2, def: 0.6 }, mods: { atkScale: 2 }, effects: [] },
      2: { skillId: 'skchr_mlynar_2', name: '未宽解的悲哀', spType: T, skillType: 'MANUAL', spInit: 10, spCost: 25, durationSec: 20, maxChargeTime: 1, blackboard: { 'attack@atk_scale': 1.9, base_attack_time: 0.3 }, mods: { atkScale: 1.9, maxTargets: 3 }, effects: [] },
      3: { skillId: 'skchr_mlynar_3', name: '未照耀的荣光', spType: T, skillType: 'MANUAL', spInit: 20, spCost: 42, durationSec: 28, maxChargeTime: 1, blackboard: { 'attack@atk_scale': 1.8, 'attack@max_target': 5 }, mods: { atkScale: 1.8, maxTargets: 5 }, effects: [] }
    }
  },
  {
    presetId: 'char_4087_ines', charId: 'char_4087_ines', nameZh: '伊内丝', profession: 'PIONEER', subProfessionId: 'agent', rarity: 6, position: 'MELEE',
    factions: { nationId: null, groupId: 'babel', teamId: null },
    tags: ['dp', 'vanguard', 'fast-redeploy', 'power-strike'],
    base: { maxHp: 2121, atk: 589, def: 281, magicResistance: 0, cost: 11, blockCnt: 1, baseAttackTime: 1.0, respawnTime: 35 },
    trustBonus: { atk: 50, def: 30 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { attackSpeed: 8 }, { talentUp: 1 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 7 },
    requiresNotImmune: [],
    defaultSkillIndex: 1,
    skills: {
      1: { skillId: 'skchr_ines_1', name: '淬影突袭', spType: A, skillType: 'AUTO', spInit: 3, spCost: 3, durationSec: 0, maxChargeTime: 1, isPowerStrike: true,
        blackboard: { cost: 2, bleed_atk_scale: 0.8 }, mods: { atkScale: 1 }, effects: [{ primitive: 'DP_GAIN', perHit: 2, on: 'strike' }] },
      2: { skillId: 'skchr_ines_2', name: '暗夜无明', spType: T, skillType: 'MANUAL', spInit: 15, spCost: 20, durationSec: 12, maxChargeTime: 1,
        blackboard: { cost: 1, atk: 1.1 }, mods: { atkPct: 1.1 }, effects: [{ primitive: 'DP_GAIN', amount: 1, on: 'activate' }] },
      3: { skillId: 'skchr_ines_3', name: '独影归途', spType: DEP, skillType: 'PASSIVE', spInit: 0, spCost: 0, durationSec: 16, maxChargeTime: 1,
        blackboard: { cost: 1, atk: 1.6, atk_scale: 2, max_target: 6 }, mods: { atkPct: 1.6, atkScale: 2, maxTargets: 6 }, effects: [] }
    }
  },
  {
    presetId: 'char_222_bpipe', charId: 'char_222_bpipe', nameZh: '风笛', profession: 'PIONEER', subProfessionId: 'charger', rarity: 6, position: 'MELEE',
    factions: { nationId: 'victoria', groupId: null, teamId: null },
    tags: ['dp', 'vanguard', 'charger', 'burst', 'full-refund'],
    base: { maxHp: 2484, atk: 586, def: 382, magicResistance: 0, cost: 13, blockCnt: 1, baseAttackTime: 1.0, respawnTime: 70 },
    trustBonus: { atk: 85 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { atk: 25 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 7, dpOnKill: 1, fullRefundOnRetreat: true },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      2: { skillId: 'skchr_bpipe_2', name: '高效冲击', spType: T, skillType: 'AUTO', spInit: 0, spCost: 4, durationSec: 0, maxChargeTime: 3, isPowerStrike: true,
        blackboard: { atk_scale: 2, cnt: 3 }, mods: { atkScale: 2 }, effects: [] },
      3: { skillId: 'skchr_bpipe_3', name: '闭膛连发', spType: T, skillType: 'MANUAL', spInit: 25, spCost: 40, durationSec: 20, maxChargeTime: 1,
        blackboard: { atk: 1.2, def: 1.2, base_attack_time: 0.7, block_cnt: 1 }, mods: { atkPct: 1.2, batOverride: 0.7, blockDelta: 1 }, effects: [] }
    }
  },
  {
    presetId: 'char_151_myrtle', charId: 'char_151_myrtle', nameZh: '桃金娘', profession: 'PIONEER', subProfessionId: 'bearer', rarity: 4, position: 'MELEE',
    factions: { nationId: 'rhodes', groupId: null, teamId: null },
    tags: ['dp', 'vanguard', 'flagbearer'],
    base: { maxHp: 1565, atk: 520, def: 300, magicResistance: 0, cost: 10, blockCnt: 1, baseAttackTime: 1.3, respawnTime: 70, level: 70 },
    trustBonus: { def: 50 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { def: 22 }, { talentUp: 1 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 8 },
    requiresNotImmune: [],
    defaultSkillIndex: 1,
    skills: {
      1: { skillId: 'skcom_assist_cost[2]', name: '支援号令·β型', spType: T, skillType: 'MANUAL', spInit: 13, spCost: 22, durationSec: 8, maxChargeTime: 1,
        blackboard: { value: 14, interval: 0.57 }, mods: { noAttack: true }, effects: [{ primitive: 'DP_GAIN', total: 14, overSec: 8, on: 'activate' }] },
      2: { skillId: 'skchr_myrtle_2', name: '治愈之翼', spType: T, skillType: 'MANUAL', spInit: 10, spCost: 24, durationSec: 16, maxChargeTime: 1,
        blackboard: { value: 16, interval: 1 }, mods: { noAttack: true }, effects: [{ primitive: 'DP_GAIN', total: 16, overSec: 16, on: 'activate' }] }
    }
  },
  {
    presetId: 'char_479_sleach', charId: 'char_479_sleach', nameZh: '琴柳', profession: 'PIONEER', subProfessionId: 'bearer', rarity: 6, position: 'MELEE',
    factions: { nationId: 'victoria', groupId: null, teamId: null },
    tags: ['dp', 'vanguard', 'flagbearer', 'stun', 'fragile', 'aura-aspd'],
    base: { maxHp: 1835, atk: 546, def: 367, magicResistance: 0, cost: 12, blockCnt: 1, baseAttackTime: 1.3, respawnTime: 70 },
    trustBonus: { atk: 40, def: 40 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { atk: 25 }, { talentUp: 1 }, { cost: -1 }]),
    combat: {
      rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 8, nextDeployCostDelta: -2,
      auras: [{ kind: 'ALLY_ASPD', value: 14 }]
    },
    requiresNotImmune: [],
    defaultSkillIndex: 2,
    skills: {
      2: { skillId: 'skchr_sleach_2', name: '信仰传承', spType: T, skillType: 'MANUAL', spInit: 15, spCost: 29, durationSec: 15, maxChargeTime: 1,
        blackboard: { def: 0.5, value: 20, 'sleach_s_2[cost].interval': 0.75 }, mods: { noAttack: true }, effects: [{ primitive: 'DP_GAIN', total: 20, overSec: 15, on: 'activate' }] },
      3: { skillId: 'skchr_sleach_3', name: '光辉旗帜', spType: T, skillType: 'MANUAL', spInit: 7, spCost: 20, durationSec: 10, maxChargeTime: 1,
        blackboard: { atk_scale: 3, stun: 3.5, cost: 10, 'debuff.damage_scale': 0.3 }, mods: { noAttack: true, rangeTiles: 2.0 },
        effects: [
          { primitive: 'DP_GAIN', amount: 10, on: 'activate' },
          { primitive: 'DAMAGE_HIT', atkScale: 3, maxTargets: 6, radius: 2.0, stunSec: 3.5, on: 'activate' },
          { primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 6, radius: 2.0, on: 'activate' },
          { primitive: 'DEBUFF_SHRED', fragile: 0.3, durationSec: 10, maxTargets: 6, radius: 2.0, on: 'activate' }
        ] }
    }
  },
  {
    presetId: 'char_358_lisa', charId: 'char_358_lisa', nameZh: '铃兰', profession: 'SUPPORT', subProfessionId: 'slower', rarity: 6, position: 'RANGED',
    factions: { nationId: 'siracusa', groupId: null, teamId: null },
    tags: ['sluggish', 'slow', 'permanent', 'aoe'],
    base: { maxHp: 1480, atk: 521, def: 128, magicResistance: 25, cost: 16, blockCnt: 1, baseAttackTime: 1.9, respawnTime: 70 },
    trustBonus: { atk: 75 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { atk: 25 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 3, damageType: 'ARTS', windupFrames: 14 },
    requiresNotImmune: ['sluggish'],
    defaultSkillIndex: 2,
    skills: {
      1: { skillId: 'skchr_lisa_1', name: '全力以赴', spType: T, skillType: 'AUTO', spInit: 0, spCost: 20, durationSec: 30, maxChargeTime: 1, blackboard: { atk: 0.8, attack_speed: 30 }, mods: { atkPct: 0.8, aspd: 30 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 0.8, on: 'hit', always: true }] },
      2: { skillId: 'skchr_lisa_2', name: '儿时的舞乐', spType: T, skillType: 'AUTO', spInit: 0, spCost: 80, durationSec: -1, maxChargeTime: 1, isPermanent: true, blackboard: { atk: 0.6, 'attack@max_target': 3 }, mods: { atkPct: 0.6, maxTargets: 3 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 0.8, on: 'hit', always: true }] },
      3: { skillId: 'skchr_lisa_3', name: '狐火渺然', spType: T, skillType: 'MANUAL', spInit: 50, spCost: 70, durationSec: 35, maxChargeTime: 1, blackboard: { scale_delta_to_one: 2 }, mods: { noAttack: true },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 0.8, on: 'hit', always: true }] }
    }
  },
  {
    presetId: 'char_206_gnosis', charId: 'char_206_gnosis', nameZh: '灵知', profession: 'SUPPORT', subProfessionId: 'underminer', rarity: 6, position: 'RANGED',
    factions: { nationId: 'kjerag', groupId: 'karlan', teamId: null },
    tags: ['frozen', 'cold', 'multi-charge', 'fragile'],
    base: { maxHp: 2035, atk: 455, def: 132, magicResistance: 25, cost: 13, blockCnt: 1, baseAttackTime: 1.6, respawnTime: 70 },
    trustBonus: { atk: 80 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { atk: 33 }, { talentUp: 1 }, { cost: -1 }]),
    combat: { rangeTiles: 3, damageType: 'ARTS', windupFrames: 12 },
    requiresNotImmune: ['frozen'],
    defaultSkillIndex: 2,
    skills: {
      1: { skillId: 'skchr_gnosis_1', name: '高速思考', spType: T, skillType: 'AUTO', spInit: 0, spCost: 4, durationSec: -1, maxChargeTime: 1, isPowerStrike: true, blackboard: { atk_scale: 1.7 }, mods: { atkScale: 1.7 }, effects: [] },
      2: { skillId: 'skchr_gnosis_2', name: '零度爆发', spType: T, skillType: 'MANUAL', spInit: 0, spCost: 6, durationSec: -1, maxChargeTime: 2, blackboard: { atk_scale: 2, cold: 4 }, mods: {},
        effects: [{ primitive: 'DAMAGE_HIT', atkScale: 2, maxTargets: 1, on: 'activate' }, { primitive: 'CONTROL_SPAN', side: 'enemy', status: 'frozen', durationSec: 4, maxTargets: 1, on: 'activate' }] },
      3: { skillId: 'skchr_gnosis_3', name: '失温症', spType: T, skillType: 'MANUAL', spInit: 25, spCost: 40, durationSec: 13, maxChargeTime: 1, blackboard: { atk_scale: 6, attack_speed: 130, max_target: 2 }, mods: { aspd: 130, maxTargets: 2 }, effects: [] }
    }
  },
  {
    presetId: 'char_1028_texas2', charId: 'char_1028_texas2', nameZh: '缄默德克萨斯', profession: 'SPECIAL', subProfessionId: 'executor', rarity: 6, position: 'MELEE',
    factions: { nationId: 'lungmen', groupId: 'penguin', teamId: null },
    tags: ['fast-redeploy', 'stun', 'silence', 'aoe'],
    base: { maxHp: 1598, atk: 569, def: 320, magicResistance: 0, cost: 10, blockCnt: 1, baseAttackTime: 0.93, respawnTime: 18 },
    trustBonus: { atk: 90 },
    potentials: pots([{ cost: -1 }, { atk: 22 }, { respawnTime: -2 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'ARTS', windupFrames: 6 },
    requiresNotImmune: ['stun'],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_texas2_1', name: '细雨无声', spType: DEP, skillType: 'PASSIVE', spInit: 0, spCost: 0, durationSec: 12, maxChargeTime: 1, blackboard: { atk: 0.7, 'attack@silence': 10 }, mods: { atkPct: 0.7 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'silence', durationSec: 10, on: 'hit' }] },
      2: { skillId: 'skchr_texas2_2', name: '阵雨连绵', spType: DEP, skillType: 'PASSIVE', spInit: 0, spCost: 0, durationSec: 10, maxChargeTime: 1, blackboard: { atk: 0.55, magic_resistance: -0.3, atk_scale: 2.4 }, mods: { atkPct: 0.55 }, effects: [] },
      3: { skillId: 'skchr_texas2_3', name: '剑雨滂沱', spType: DEP, skillType: 'PASSIVE', spInit: 0, spCost: 0, durationSec: 8, maxChargeTime: 1, blackboard: { atk_scale: 1.3, stun: 0.2, max_target: 4, 'appear.atk_scale': 1.65, 'appear.stun': 2 }, mods: { atkScale: 1.3, maxTargets: 4 },
        effects: [{ primitive: 'DAMAGE_HIT', atkScale: 1.65, maxTargets: 4, radius: 1.5, stunSec: 2, on: 'activate' }, { primitive: 'CONTROL_SPAN', side: 'enemy', status: 'stun', durationSec: 0.2, on: 'hit' }] }
    }
  },
  {
    presetId: 'char_1029_yato2', charId: 'char_1029_yato2', nameZh: '麒麟R夜刀', profession: 'SPECIAL', subProfessionId: 'executor', rarity: 6, position: 'MELEE',
    factions: { nationId: 'rhodes', groupId: null, teamId: 'action4' },
    tags: ['fast-redeploy', 'burst', 'permanent'],
    base: { maxHp: 1629, atk: 565, def: 318, magicResistance: 0, cost: 10, blockCnt: 1, baseAttackTime: 0.93, respawnTime: 18 },
    trustBonus: { atk: 90 },
    potentials: pots([{ cost: -1 }, { atk: 22 }, { respawnTime: -2 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 1, damageType: 'PHYSICAL', windupFrames: 6 },
    requiresNotImmune: [],
    defaultSkillIndex: 1,
    skills: {
      1: { skillId: 'skchr_yato2_1', name: '鬼人化', spType: DEP, skillType: 'PASSIVE', spInit: 0, spCost: 0, durationSec: 20, maxChargeTime: 1, blackboard: { attack_speed: 100 }, mods: { aspd: 100 }, effects: [] },
      2: { skillId: 'skchr_yato2_2', name: '乱舞', spType: DEP, skillType: 'PASSIVE', spInit: 0, spCost: 0, durationSec: -1, maxChargeTime: 1, isPermanent: true, blackboard: { atk_scale: 1.5, taunt_level: 1 }, mods: { atkScale: 1.5 }, effects: [] },
      3: { skillId: 'skchr_yato2_3', name: '空中回旋乱舞', spType: DEP, skillType: 'PASSIVE', spInit: 0, spCost: 0, durationSec: -1, maxChargeTime: 1, isPermanent: true, blackboard: { atk_scale: 3, min_dist: 2, max_dist: 5 }, mods: { atkScale: 3 }, effects: [] }
    }
  },
  {
    presetId: 'char_003_kalts', charId: 'char_003_kalts', nameZh: '凯尔希', profession: 'MEDIC', subProfessionId: 'physician', rarity: 6, position: 'RANGED',
    factions: { nationId: 'rhodes', groupId: null, teamId: null },
    tags: ['heal', 'summon', 'def-buff'],
    base: { maxHp: 1633, atk: 490, def: 215, magicResistance: 0, cost: 20, blockCnt: 1, baseAttackTime: 2.85, respawnTime: 70 },
    trustBonus: { maxHp: 400, def: 40 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { atk: 25 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 3, damageType: 'HEAL', attackMode: 'NONE', windupFrames: 20, summonCharId: 'char_4179_monstr' },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_kalts_1', name: '指令：结构加固', spType: T, skillType: 'MANUAL', spInit: 10, spCost: 20, durationSec: 40, maxChargeTime: 1, blackboard: { def: 1.5 }, mods: {}, effects: [] },
      2: { skillId: 'skchr_kalts_2', name: '指令：战术协同', spType: T, skillType: 'MANUAL', spInit: 0, spCost: 8, durationSec: 20, maxChargeTime: 1, blackboard: { attack_speed: 100, 'attack@atk': 0.9 }, mods: { aspd: 100 }, effects: [] },
      3: { skillId: 'skchr_kalts_3', name: '指令：熔毁', spType: T, skillType: 'MANUAL', spInit: 0, spCost: 15, durationSec: 20, maxChargeTime: 1, blackboard: { 'attack@atk': 2.6, 'attack@def': 2 }, mods: {}, effects: [] }
    }
  },
  {
    presetId: 'char_4048_doroth', charId: 'char_4048_doroth', nameZh: '多萝西', profession: 'SPECIAL', subProfessionId: 'traper', rarity: 6, position: 'RANGED',
    factions: { nationId: 'columbia', groupId: 'rhine', teamId: null },
    tags: ['trap', 'sluggish', 'def-shred', 'power-strike'],
    base: { maxHp: 1502, atk: 581, def: 172, magicResistance: 0, cost: 12, blockCnt: 1, baseAttackTime: 0.85, respawnTime: 70 },
    trustBonus: { atk: 80 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { atk: 27 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 3, damageType: 'ARTS', windupFrames: 6 },
    requiresNotImmune: ['sluggish'],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_doroth_1', name: '危险目标清除', spType: T, skillType: 'AUTO', spInit: 0, spCost: 12, durationSec: -1, maxChargeTime: 1, isPowerStrike: true, blackboard: { atk_scale: 4.5, def: -0.35, duration: 5 }, mods: { atkScale: 4.5 }, effects: [] },
      2: { skillId: 'skchr_doroth_2', name: '流沙区域生成', spType: T, skillType: 'AUTO', spInit: 0, spCost: 12, durationSec: -1, maxChargeTime: 1, isPowerStrike: true, blackboard: { atk_scale: 3, duration: 3.5 }, mods: { atkScale: 3 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'root', durationSec: 3.5, on: 'strike' }] },
      3: { skillId: 'skchr_doroth_3', name: '高速共振排障', spType: T, skillType: 'AUTO', spInit: 0, spCost: 12, durationSec: -1, maxChargeTime: 1, isPowerStrike: true, blackboard: { atk_scale: 3.5, sluggish: 5 }, mods: { atkScale: 3.5 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 5, on: 'strike' }] }
    }
  },
  {
    presetId: 'char_4228_closur', charId: 'char_4228_closur', nameZh: '可露希尔', profession: 'PIONEER', subProfessionId: 'tactician', rarity: 6, position: 'RANGED',
    factions: { nationId: 'rhodes', groupId: null, teamId: null },
    tags: ['dp', 'vanguard', 'tactician', 'dp-overdraft', 'slow', 'cc5'],
    base: { maxHp: 1762, atk: 480, def: 131, magicResistance: 0, cost: 15, blockCnt: 1, baseAttackTime: 1.0, respawnTime: 70 },
    trustBonus: { atk: 60, def: 20 },
    potentials: pots([{ cost: -1 }, { talentUp: 2 }, { atk: 25 }, { attackSpeed: 8 }, { cost: -1 }]),
    combat: { rangeTiles: 3.16, damageType: 'PHYSICAL', windupFrames: 10, dpFloor: -5 },
    requiresNotImmune: [],
    defaultSkillIndex: 2,
    skills: {
      1: { skillId: 'skchr_closur_1', name: '递归策略', spType: T, skillType: 'MANUAL', spInit: 1, spCost: 8, durationSec: 8, maxChargeTime: 1,
        blackboard: { cost: 3 }, mods: {}, effects: [{ primitive: 'DP_GAIN', total: 6, overSec: 8, on: 'activate' }] },
      2: { skillId: 'skchr_closur_2', name: '模型扩展', spType: T, skillType: 'MANUAL', spInit: 34, spCost: 40, durationSec: 30, maxChargeTime: 1,
        blackboard: { cost: 10, cost_period: 15, cost_return: 0.4, atk: 0.8, 'attack@max_target': 2 },
        mods: { atkPct: 0.8, maxTargets: 2 },
        effects: [
          { primitive: 'DP_GAIN', amount: 10, on: 'activate' },
          { primitive: 'DP_GAIN', total: 15, overSec: 30, on: 'activate' }
        ] },
      3: { skillId: 'skchr_closur_3', name: 'Q.E.D.', spType: T, skillType: 'MANUAL', spInit: 23, spCost: 30, durationSec: 30, maxChargeTime: 1,
        blackboard: { 'attack@atk_scale': 2.5, base_attack_time: -0.5, cost_period: 18, 'attack@slow_down_max': 0.6 },
        mods: { atkScale: 2.5, batDelta: -0.5, maxTargets: 5 },
        effects: [
          { primitive: 'DP_GAIN', total: 18, overSec: 30, on: 'activate' },
          { primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 3, on: 'hit' }
        ] }
    }
  },
  {
    presetId: 'char_249_mlyss', charId: 'char_249_mlyss', nameZh: '缪尔赛思', profession: 'PIONEER', subProfessionId: 'tactician', rarity: 6, position: 'RANGED',
    factions: { nationId: 'columbia', groupId: 'rhine', teamId: null },
    tags: ['dp', 'vanguard', 'tactician', 'rhine', 'root', 'clone', 'cc5'],
    base: { maxHp: 1813, atk: 497, def: 117, magicResistance: 0, cost: 15, blockCnt: 1, baseAttackTime: 1.0, respawnTime: 70 },
    trustBonus: { atk: 40, def: 40 },
    potentials: pots([{ cost: -1 }, { respawnTime: -4 }, { atk: 25 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 3.16, damageType: 'PHYSICAL', windupFrames: 10, selfCostDelta: -5 },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_mlyss_1', name: '渐进性润化', spType: T, skillType: 'MANUAL', spInit: 8, spCost: 28, durationSec: 15, maxChargeTime: 1,
        blackboard: { fake_cost: 15, atk: 0.5, attack_speed: 35 }, mods: { atkPct: 0.5, aspd: 35 },
        effects: [{ primitive: 'DP_GAIN', total: 15, overSec: 15, on: 'activate' }] },
      2: { skillId: 'skchr_mlyss_2', name: '生态耦合', spType: T, skillType: 'MANUAL', spInit: 18, spCost: 35, durationSec: 15, maxChargeTime: 1,
        blackboard: { cost: 15, atk: 0.5 }, mods: { atkPct: 0.5, maxTargets: 2 },
        effects: [{ primitive: 'DP_GAIN', amount: 15, on: 'activate' }] },
      3: { skillId: 'skchr_mlyss_3', name: '浅层非熵适应', spType: T, skillType: 'MANUAL', spInit: 18, spCost: 35, durationSec: 15, maxChargeTime: 1,
        blackboard: { cost: 15, atk: 0.5, 'mlyss_s_3[unmoveable].duration': 1.5 }, mods: { atkPct: 0.5, maxTargets: 2 },
        effects: [
          { primitive: 'DP_GAIN', amount: 15, on: 'activate' },
          { primitive: 'CONTROL_SPAN', side: 'enemy', status: 'root', durationSec: 1.5, on: 'hit' }
        ] }
    }
  },
  {
    presetId: 'char_4204_mantra', charId: 'char_4204_mantra', nameZh: '真言', profession: 'CASTER', subProfessionId: 'primcaster', rarity: 6, position: 'RANGED',
    factions: { nationId: 'rhodes', groupId: 'elite', teamId: null },
    tags: ['element:nervous', 'palsy', 'element-burst', 'stealth-reveal', 'cc5'],
    base: { maxHp: 1428, atk: 695, def: 130, magicResistance: 15, cost: 21, blockCnt: 1, baseAttackTime: 1.6, respawnTime: 70 },
    trustBonus: { maxHp: 180, atk: 60 },
    potentials: pots([{ cost: -1 }, { respawnTime: -6 }, { atk: 31 }, { talentUp: 1 }, { cost: -1 }]),
    combat: {
      rangeTiles: 3.0, damageType: 'ARTS', windupFrames: 12,
      elementOnHit: { element: 'NERVOUS', atkRatio: 0.25 },
      palsyElementalScale: 1.55
    },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_mantra_1', name: '共鸣溃缩', spType: A, skillType: 'AUTO', spInit: 0, spCost: 2, durationSec: -1, maxChargeTime: 1, isPowerStrike: true,
        blackboard: { atk_scale: 3.25, ep_damage_ratio: 0.3 }, mods: { atkScale: 3.25 },
        effects: [{ primitive: 'ELEMENT_BUILDUP', element: 'NERVOUS', atkRatio: 0.3, on: 'strike' }] },
      2: { skillId: 'skchr_mantra_2', name: '意识联协', spType: T, skillType: 'MANUAL', spInit: 18, spCost: 25, durationSec: 25, maxChargeTime: 1,
        blackboard: { 'attack@atk_scale': 2.4, 'attack@ep_damage_ratio': 0.18 }, mods: { atkScale: 2.4, maxTargets: 3 },
        effects: [{ primitive: 'ELEMENT_BUILDUP', element: 'NERVOUS', atkRatio: 0.18, on: 'hit' }] },
      3: { skillId: 'skchr_mantra_3', name: '无言为真', spType: T, skillType: 'MANUAL', spInit: 31, spCost: 40, durationSec: 40, maxChargeTime: 1,
        blackboard: { atk: 2.75, 'attack@max_target': 2, atk_scale: 1.85, max_target: 2, per_active: 2, max_trigger_cnt: 3 },
        mods: { atkPct: 2.75, maxTargets: 2, rangeTiles: 3.61, palsyElementalScale: 1.85, palsyChainTargets: 1, onAllySkillPalsy: 2 },
        effects: [
          { primitive: 'STEALTH_REVEAL', radius: 3.61, durationSec: 40, on: 'activate' },
          { primitive: 'CONTROL_SPAN', side: 'enemy', status: 'palsy', durationSec: 1.5, on: 'hit' }
        ] }
    }
  },
  {
    presetId: 'char_2027_wang', charId: 'char_2027_wang', nameZh: '望', profession: 'SPECIAL', subProfessionId: 'traper', rarity: 6, position: 'RANGED',
    factions: { nationId: 'yan', groupId: 'sui', teamId: null },
    tags: ['trap', 'ammo', 'arts', 'res-shred', 'sui', 'cc5'],
    base: { maxHp: 1480, atk: 589, def: 174, magicResistance: 0, cost: 12, blockCnt: 1, baseAttackTime: 0.85, respawnTime: 70 },
    trustBonus: { atk: 80 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { atk: 27 }, { talentUp: 2 }, { cost: -1 }]),
    combat: { rangeTiles: 3.16, damageType: 'ARTS', windupFrames: 10, passiveResShredFlat: 13 },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_wang_1', name: '取势', spType: T, skillType: 'MANUAL', spInit: 0, spCost: 16, durationSec: -1, maxChargeTime: 1,
        blackboard: { 'attack@atk_scale': 1.35, 'attack@sluggish': 6.5 }, mods: { atkScale: 1.35 },
        effects: [{ primitive: 'CONTROL_SPAN', side: 'enemy', status: 'sluggish', durationSec: 6.5, on: 'hit' }] },
      2: { skillId: 'skchr_wang_2', name: '连星', spType: T, skillType: 'MANUAL', spInit: 0, spCost: 15, durationSec: -1, maxChargeTime: 1,
        blackboard: { 'attack@atk_scale': 5.8 }, mods: { atkScale: 5.8 }, effects: [] },
      3: { skillId: 'skchr_wang_3', name: '天下劫', spType: T, skillType: 'MANUAL', spInit: 38, spCost: 50, durationSec: -1, maxChargeTime: 1, ammo: 20, manualCancel: true,
        blackboard: { cnt: 8, trigger_time: 20, atk_scale: 3.8 },
        mods: { atkScale: 5.4, maxTargets: 3, rangeTiles: 4.47, resShredFlat: 46, batOverride: 1.2 },
        effects: [
          { primitive: 'AMMO_COUNT', ammo: 20, manualCancel: true, on: 'activate' },
          { primitive: 'DEBUFF_SHRED', resShredFlat: 13, durationSec: 5, on: 'hit' }
        ] }
    }
  },
  {
    presetId: 'char_4179_monstr', charId: 'char_4179_monstr', nameZh: 'Mon3tr', profession: 'MEDIC', subProfessionId: 'chainhealer', rarity: 6, position: 'RANGED',
    factions: { nationId: 'rhodes', groupId: null, teamId: null },
    tags: ['medic', 'true-damage', 'reconstructor', 'aura-atk', 'aura-aspd', 'cc5'],
    base: { maxHp: 1735, atk: 528, def: 221, magicResistance: 0, cost: 18, blockCnt: 1, baseAttackTime: 2.85, respawnTime: 70 },
    trustBonus: { maxHp: 500, atk: 30 },
    potentials: pots([{ cost: -1 }, { talentUp: 1 }, { atk: 25 }, { cost: -1 }, { talentUp: 2 }]),
    combat: {
      rangeTiles: 2.24, damageType: 'TRUE', attackMode: 'SKILL_ONLY', windupFrames: 11,
      chargesSpOnHeal: true,
      auras: [{ kind: 'ALLY_ATK', value: 0.25 }, { kind: 'ALLY_ASPD', value: 24 }]
    },
    requiresNotImmune: [],
    defaultSkillIndex: 3,
    skills: {
      1: { skillId: 'skchr_monstr_1', name: '策略：超压链接', spType: A, skillType: 'AUTO', spInit: 0, spCost: 2, durationSec: -1, maxChargeTime: 1, isPowerStrike: true,
        blackboard: { heal_scale: 2 }, mods: {}, effects: [{ primitive: 'HEAL_SHIELD', healScale: 2, on: 'strike' }] },
      2: { skillId: 'skchr_monstr_2', name: '策略：超负荷', spType: A, skillType: 'MANUAL', spInit: 13, spCost: 15, durationSec: 30, maxChargeTime: 1,
        blackboard: { talent_scale: 2.8 }, mods: {}, effects: [] },
      3: { skillId: 'skchr_monstr_3', name: '策略：熔毁', spType: A, skillType: 'MANUAL', spInit: 11, spCost: 15, durationSec: 25, maxChargeTime: 1,
        blackboard: { atk: 3.3, base_attack_time: -1.5, block_cnt: 2, max_hp: 5000, 'attack@heal_scale': 0.5 },
        mods: { atkPct: 3.3, batDelta: -1.5, blockDelta: 2, meleeBlock: true, maxTargets: 3, damageType: 'TRUE', rangeTiles: 2.5 },
        effects: [{ primitive: 'HEAL_SHIELD', healScale: 0.5, on: 'hit' }] }
    }
  }
];

const BUILTIN_PRESET_IDS = Object.freeze(BUILTIN_CARDS.map((c) => c.presetId));

function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

const registry = new Map();
function resetPresets() {
  registry.clear();
  for (const c of BUILTIN_CARDS) registry.set(c.presetId, Object.freeze(Object.assign({ schemaVersion: 1 }, clone(c))));
}
resetPresets();

/** Validate an (edited) preset card; returns { ok, errors }. */
function validatePresetCard(card) {
  const errors = [];
  if (!card || typeof card !== 'object') return { ok: false, errors: ['card must be an object'] };
  for (const k of ['presetId', 'charId', 'profession', 'position']) if (!card[k]) errors.push(`missing ${k}`);
  if (!card.base || typeof card.base !== 'object') errors.push('missing base');
  else for (const k of ['maxHp', 'atk', 'def', 'cost', 'baseAttackTime']) if (!Number.isFinite(Number(card.base[k]))) errors.push(`base.${k} must be numeric`);
  if (!card.skills || !Object.keys(card.skills).length) errors.push('missing skills');
  else {
    for (const [idx, s] of Object.entries(card.skills)) {
      if (!Number.isFinite(Number(s.spCost))) errors.push(`skills.${idx}.spCost must be numeric`);
      if (!Number.isFinite(Number(s.durationSec))) errors.push(`skills.${idx}.durationSec must be numeric`);
      if (Number(s.durationSec) <= 0 && s.isPermanent && s.isPowerStrike) errors.push(`skills.${idx} cannot be both permanent and power strike`);
      for (const ef of (s.effects || [])) if (!ef.primitive) errors.push(`skills.${idx} effect missing primitive`);
    }
    if (card.defaultSkillIndex != null && !card.skills[card.defaultSkillIndex]) errors.push('defaultSkillIndex not in skills');
  }
  return { ok: errors.length === 0, errors };
}

/** Register / override a custom card (e.g. from .akpack). */
function registerPreset(card) {
  const v = validatePresetCard(card);
  if (!v.ok) throw new Error('invalid preset card: ' + v.errors.join('; '));
  registry.set(card.presetId, Object.freeze(Object.assign({ schemaVersion: 1 }, clone(card))));
  return card.presetId;
}

function getPreset(presetId) { return registry.get(presetId) || null; }
/** Editable deep copy. */
function clonePreset(presetId) { const c = getPreset(presetId); return c ? clone(c) : null; }
function listPresets() {
  return [...registry.values()].map((c) => ({ presetId: c.presetId, charId: c.charId, nameZh: c.nameZh, profession: c.profession, position: c.position, tags: c.tags.slice(), defaultSkillIndex: c.defaultSkillIndex, skillIndices: Object.keys(c.skills).map(Number) }));
}

/**
 * Resolve a preset into the ResolvedOperatorStats contract.
 * build: { potential (1..6), trust (0..100), skillIndex, skillLevel }
 */
function resolvePresetStats(presetOrId, build) {
  const card = typeof presetOrId === 'string' ? getPreset(presetOrId) : presetOrId;
  if (!card) throw new Error(`unknown preset ${presetOrId}`);
  const b = build || {};
  const potential = b.potential == null ? 6 : Number(b.potential);
  if (!Number.isInteger(potential) || potential < 1 || potential > 6) throw new RangeError(`potential must be an integer 1..6 (got ${b.potential})`);
  const trust = Math.min(100, Math.max(0, Number(b.trust == null ? 100 : b.trust)));
  const skillIndex = Number(b.skillIndex != null ? b.skillIndex : card.defaultSkillIndex);
  const skill = card.skills[skillIndex] || card.skills[card.defaultSkillIndex];
  const st = Object.assign({ magicResistance: 0, blockCnt: 1, attackSpeed: 100, respawnTime: 70 }, card.base);
  const tb = card.trustBonus || {};
  for (const k of ['maxHp', 'atk', 'def']) if (tb[k]) st[k] += Math.round(tb[k] * trust / 100);
  const ups = [];
  for (const p of (card.potentials || [])) {
    if (p.potential > potential) continue;
    for (const k of ['cost', 'atk', 'maxHp', 'def', 'attackSpeed', 'respawnTime', 'magicResistance']) if (p[k]) st[k] += p[k];
    if (p.talentUp) ups.push({ potential: p.potential, talentUp: p.talentUp });
  }
  return {
    charId: card.charId,
    nameZh: card.nameZh,
    profession: card.profession,
    subProfessionId: card.subProfessionId,
    rarity: card.rarity,
    position: card.position,
    maxHp: st.maxHp, atk: st.atk, def: st.def, magicResistance: st.magicResistance,
    cost: st.cost, blockCnt: st.blockCnt, baseAttackTime: st.baseAttackTime, attackSpeed: st.attackSpeed, respawnTime: st.respawnTime,
    skillId: skill ? skill.skillId : null,
    skillName: skill ? skill.name : null,
    spType: skill ? skill.spType : null,
    skillType: skill ? skill.skillType : null,
    spInit: skill ? skill.spInit : 0,
    spCost: skill ? skill.spCost : 0,
    durationSec: skill ? skill.durationSec : 0,
    maxChargeTime: skill ? skill.maxChargeTime : 1,
    skillBlackboard: skill ? Object.assign({}, skill.blackboard) : {},
    hiddenBlackboardKeys: [],
    factions: Object.assign({}, card.factions),
    activeModule: null,
    overrideTokenKey: null,
    build: { charId: card.charId, elite: 2, level: st.level || card.base.level || 90, potential, trust, skillIndex, skillLevel: 10, moduleId: null, moduleLevel: 0 },
    talents: [],
    trait: Object.assign({}, card.combat && card.combat.trait),
    potentialTalentUps: ups
  };
}

/**
 * Expand a playbook operator entry that references a preset:
 *   { unitId, presetId, build?, skillIndex?, tile, ...overrides }
 * into a fully specified sim entry (stats + skill + combat). Entry fields win.
 */
function expandOperatorEntry(entry) {
  const card = getPreset(entry.presetId);
  if (!card) throw new Error(`unknown preset ${entry.presetId}`);
  const build = Object.assign({}, entry.build || {});
  if (entry.skillIndex != null) build.skillIndex = entry.skillIndex;
  const stats = entry.stats || resolvePresetStats(card, build);
  const skillIndex = stats.build.skillIndex;
  const skillCard = card.skills[skillIndex] || card.skills[card.defaultSkillIndex];
  const skill = entry.skill ? Object.assign({}, skillCard, entry.skill) : Object.assign({}, skillCard);
  if (entry.skill && entry.skill.mods) skill.mods = Object.assign({}, skillCard.mods, entry.skill.mods);
  const combat = card.combat || {};
  const out = Object.assign({ baselineAspd: 100 }, combat, entry, { stats, skill });
  out.unitId = entry.unitId || card.charId;
  out.presetId = card.presetId;
  if (skill.mods && skill.mods.attackMode) out.attackMode = skill.mods.attackMode;
  if (combat.liberator && out.liberator == null) out.liberator = true;
  return out;
}

module.exports = {
  BUILTIN_PRESET_IDS,
  getPreset,
  clonePreset,
  listPresets,
  registerPreset,
  resetPresets,
  validatePresetCard,
  resolvePresetStats,
  expandOperatorEntry
};
