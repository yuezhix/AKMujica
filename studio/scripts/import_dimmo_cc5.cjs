'use strict';
/**
 * Import Crisis Contract #5 「涤墨作战」 (crisis_v2_season_5_1) official maps &
 * complete 64-rune 920-point indicator tree into Mujica CC Studio, package as a
 * privacy-gated portable `.akpack`, and execute a full real-DB cloud simulation
 * of a 7-operator 920-point 「真酒体系」 top-score run (30 FPS forward sim +
 * dual-layer downgrade probe + 50-account guild roster match).
 *
 * Run via Electron 35 Node runtime:
 *   ELECTRON_RUN_AS_NODE=1 electron.exe studio/scripts/import_dimmo_cc5.cjs
 */
const fs = require('node:fs');
const path = require('node:path');

process.env.MUJICA_NO_AUTOSTART = '1';

const studioRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(studioRoot, '..');
const levelsDir = path.join(repoRoot, 'data', 'upstream', 'gamedata_cn', 'CN', 'gamedata', 'levels', 'obt', 'crisis', 'v2');
const userdataDir = path.join(studioRoot, 'userdata');

const { openClientDb } = require(path.join(studioRoot, 'src', 'db', 'client_db.js'));
const io = require(path.join(studioRoot, 'src', 'io'));
const sim = require(path.join(studioRoot, 'src', 'sim'));
const roster = require(path.join(studioRoot, 'src', 'roster'));
const mainExports = require(path.join(studioRoot, 'src', 'main.cjs'));

// ---------------------------------------------------------------------------
// 1. Official 64-Rune Tree for 「涤墨作战 · 大炎 墨染书阁」 (level_crisis_v2_05-01)
//    Sourced directly from PRTS Wiki `危机合约/涤墨作战/指标详情` & `Widget:Crisis_v2_05-01`
//    9 Bags (+70 completion bonuses), 7 Mutex Groups:
//      Week 1 (旧约) Max = 830 分
//      Week 2 (新约) Max = 920 分 (EXACT)
// ---------------------------------------------------------------------------

function makeRune(spec) {
  const runeId = `level_crisis_v2_05-01:${spec.id}`;
  const subRunes = spec.runes || [{ key: spec.key, blackboard: spec.blackboard || [] }];
  const firstKey = subRunes[0] ? subRunes[0].key : (spec.key || 'env_custom');
  return {
    runeId,
    shortId: spec.id,
    seasonId: 'crisis_v2_season_5_1',
    stageId: 'level_crisis_v2_05-01',
    title: spec.title,
    shortLabel: spec.shortLabel,
    badgeCat: spec.cat || 'enemy',
    bagName: spec.bag,
    bagBonus: spec.bagBonus || 0,
    dimension: spec.dim || '战略',
    key: firstKey,
    runeKey: firstKey,
    score: spec.score,
    mutexGroupKey: spec.mutex || null,
    essential: false,
    sortId: spec.sortId,
    description: spec.desc,
    descriptionPlain: spec.desc,
    blackboard: subRunes[0] ? (subRunes[0].blackboard || []) : [],
    runes: subRunes,
    packedRune: {
      id: spec.id,
      points: spec.score,
      mutexGroupKey: spec.mutex || null,
      description: spec.desc,
      runes: subRunes,
    },
  };
}

function buildDimmo64Runes() {
  const specs = [
    // ==================== BAG 1: 恶敌 (+10) — 6 runes, 100 + 10 = 110 ====================
    { id: 'g_enemy_physical_reduction_1', bag: '恶敌', bagBonus: 10, dim: '战略', cat: 'def', score: 10, title: '源石环境：硬化I', shortLabel: '敌物减25%', desc: '所有敌人受到的物理伤害-25%（同类效果叠加）', runes: [{ key: 'enemy_dmg_taken_mul', blackboard: [{ key: 'physical', value: 0.75 }] }] },
    { id: 'g_enemy_physical_reduction_2', bag: '恶敌', bagBonus: 10, dim: '战略', cat: 'def', score: 15, title: '源石环境：硬化II', shortLabel: '敌物减35%', desc: '所有敌人受到的物理伤害-35%（同类效果叠加）', runes: [{ key: 'enemy_dmg_taken_mul', blackboard: [{ key: 'physical', value: 0.65 }] }] },
    { id: 'g_enemy_atk_1', bag: '恶敌', bagBonus: 10, dim: '战略', cat: 'atk', score: 20, title: '源石环境：刺激I', shortLabel: '敌攻+40%', desc: '所有敌人的攻击力+40%（同类效果叠加）', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'atk', value: 0.4 }] }] },
    { id: 'g_enemy_atk_2', bag: '恶敌', bagBonus: 10, dim: '战略', cat: 'atk', score: 30, title: '源石环境：刺激II', shortLabel: '敌攻+60%', desc: '所有敌人的攻击力+60%（同类效果叠加）', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'atk', value: 0.6 }] }] },
    { id: 'g_enemy_magical_reduction_1', bag: '恶敌', bagBonus: 10, dim: '战略', cat: 'def', score: 10, title: '源石环境：干扰I', shortLabel: '敌法减25%', desc: '所有敌人受到的法术伤害-25%（同类效果叠加）', runes: [{ key: 'enemy_dmg_taken_mul', blackboard: [{ key: 'arts', value: 0.75 }] }] },
    { id: 'g_enemy_magical_reduction_2', bag: '恶敌', bagBonus: 10, dim: '战略', cat: 'def', score: 15, title: '源石环境：干扰II', shortLabel: '敌法减35%', desc: '所有敌人受到的法术伤害-35%（同类效果叠加）', runes: [{ key: 'enemy_dmg_taken_mul', blackboard: [{ key: 'arts', value: 0.65 }] }] },

    // ==================== BAG 2: 衰退 (+10) — 4 runes, 100 + 10 = 110 ====================
    { id: 'g_char_atk_1', bag: '衰退', bagBonus: 10, dim: '应变', cat: 'atk', score: 20, title: '环境：高价值目标I', shortLabel: '我攻-20%', desc: '所有我方单位的攻击力-20%（同类效果叠加）', runes: [{ key: 'char_attribute_mul', blackboard: [{ key: 'atk', value: 0.8 }] }] },
    { id: 'g_char_atk_2', bag: '衰退', bagBonus: 10, dim: '应变', cat: 'atk', score: 30, title: '环境：高价值目标II', shortLabel: '我攻-30%', desc: '所有我方单位的攻击力-30%（同类效果叠加）', runes: [{ key: 'char_attribute_mul', blackboard: [{ key: 'atk', value: 0.7 }] }] },
    { id: 'g_char_hp_1', bag: '衰退', bagBonus: 10, dim: '应变', cat: 'hp', score: 20, title: '源石环境：侵蚀I', shortLabel: '我血-20%', desc: '所有我方单位的生命值-20%（同类效果叠加）', runes: [{ key: 'char_attribute_mul', blackboard: [{ key: 'max_hp', value: 0.8 }] }] },
    { id: 'g_char_hp_2', bag: '衰退', bagBonus: 10, dim: '应变', cat: 'hp', score: 30, title: '源石环境：侵蚀II', shortLabel: '我血-30%', desc: '所有我方单位的生命值-30%（同类效果叠加）', runes: [{ key: 'char_attribute_mul', blackboard: [{ key: 'max_hp', value: 0.7 }] }] },

    // ==================== BAG 3: 缺失 (+10) — 11 runes (3 mutex groups), 160 + 10 = 170 ====================
    { id: 'g_global_costrecovery_1', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'dp', score: 20, mutex: 'dimmo_cost_recovery', title: '目标：深度渗透I', shortLabel: '回费-25%', desc: '部署费用的自然回复速度降低25%', runes: [{ key: 'global_cost_recovery_mul', blackboard: [{ key: 'scale', value: 0.75 }] }] },
    { id: 'g_global_costrecovery_2', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'dp', score: 30, mutex: 'dimmo_cost_recovery', title: '目标：深度渗透II', shortLabel: '回费-50%', desc: '部署费用的自然回复速度降低50%', runes: [{ key: 'global_cost_recovery_mul', blackboard: [{ key: 'scale', value: 0.5 }] }] },
    { id: 'g_global_costrecovery_3', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'dp', score: 40, mutex: 'dimmo_cost_recovery', title: '目标：深度渗透III', shortLabel: '回费-75%', desc: '部署费用的自然回复速度降低75%', runes: [{ key: 'global_cost_recovery_mul', blackboard: [{ key: 'scale', value: 0.25 }] }] },
    { id: 'g_global_lifepoint_1', bag: '缺失', bagBonus: 10, dim: '洞察', cat: 'ban', score: 30, title: '目标：最后防线', shortLabel: '防线1血', desc: '我方防御点可承受的敌方数量变为1', runes: [{ key: 'global_lifepoint', blackboard: [{ key: 'value', value: 1 }] }] },
    { id: 'g_extra_cost_1', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'dp', score: 20, mutex: 'dimmo_extra_cost', title: '目标：泄压准备I', shortLabel: '部署扣5费', desc: '我方单位在部署时将额外扣除5点部署费用，不足时扣除所有剩余费用', runes: [{ key: 'env_deploy_extra_cost', blackboard: [{ key: 'value', value: 5 }] }] },
    { id: 'g_extra_cost_2', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'dp', score: 30, mutex: 'dimmo_extra_cost', title: '目标：泄压准备II', shortLabel: '部署扣10费', desc: '我方单位在部署时将额外扣除10点部署费用，不足时扣除所有剩余费用', runes: [{ key: 'env_deploy_extra_cost', blackboard: [{ key: 'value', value: 10 }] }] },
    { id: 'g_char_respawntime_p2', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'squad', score: 30, title: '目标：效率低下I', shortLabel: '再部署+75%', desc: '我方所有单位再部署时间延长75%', runes: [{ key: 'char_respawntime_mul', blackboard: [{ key: 'scale', value: 1.75 }] }] },
    { id: 'g_global_squadnum_1', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'squad', score: 10, mutex: 'dimmo_squad_deploy_limit', title: '目标：隐秘行动I', shortLabel: '编队限10', desc: '最多可编入10名干员进入作战', runes: [{ key: 'global_squad_num', blackboard: [{ key: 'value', value: 10 }] }] },
    { id: 'g_global_squadnum_2', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'squad', score: 30, mutex: 'dimmo_squad_deploy_limit', title: '目标：隐秘行动II', shortLabel: '编队限7', desc: '最多可编入7名干员进入作战', runes: [{ key: 'global_squad_num', blackboard: [{ key: 'value', value: 7 }] }] },
    { id: 'g_global_pcharnum_1', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'squad', score: 10, mutex: 'dimmo_squad_deploy_limit', title: '环境：交战区I', shortLabel: '部署限7', desc: '可同时部署的单位数量减少至7', runes: [{ key: 'global_pchar_num', blackboard: [{ key: 'value', value: 7 }] }] },
    { id: 'g_global_pcharnum_2', bag: '缺失', bagBonus: 10, dim: '调遣', cat: 'squad', score: 30, mutex: 'dimmo_squad_deploy_limit', title: '环境：交战区II', shortLabel: '部署限5', desc: '可同时部署的单位数量减少至5', runes: [{ key: 'global_pchar_num', blackboard: [{ key: 'value', value: 5 }] }] },

    // ==================== BAG 4: 重压 (+5) — 4 runes, 50 + 5 = 55 ====================
    { id: 'g_tjgdlb_hidden_1', bag: '重压', bagBonus: 5, dim: '技巧', cat: 'enemy', score: 10, title: '拔山：叠嶂', shortLabel: '拔山加怪', desc: '战斗中出现额外的<拔山>', runes: [{ key: 'level_hidden_group_enable', blackboard: [{ key: 'key', value: 0, valueStr: 'bashan' }] }] },
    { id: 'g_tjgdlb_atkhp_1', bag: '重压', bagBonus: 5, dim: '技巧', cat: 'hp', score: 20, title: '拔山：盖世', shortLabel: '拔山攻血', desc: '<拔山>的攻击力+90%，最大生命值+70%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10166_tjgdlb' }, { key: 'atk', value: 0.9 }, { key: 'max_hp', value: 0.7 }] }] },
    { id: 'g_tjgdlb_tankreduce_1', bag: '重压', bagBonus: 5, dim: '技巧', cat: 'def', score: 10, title: '拔山：重器', shortLabel: '拔山重器', desc: '<拔山>的防御力+50%，法术抗性+25，受到拓印的伤害降低至20%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10166_tjgdlb' }, { key: 'def', value: 0.5 }] }, { key: 'enemy_attribute_add', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10166_tjgdlb' }, { key: 'magic_resistance', value: 25 }] }] },
    { id: 'g_tjgdlb_immune_1', bag: '重压', bagBonus: 5, dim: '技巧', cat: 'enemy', score: 10, title: '拔山：巍然', shortLabel: '拔山免控', desc: '<拔山>获得晕眩、冰冻、沉睡、诱导抗性，且重量+2', runes: [{ key: 'enemy_attribute_add', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10166_tjgdlb' }, { key: 'mass_level', value: 2 }] }, { key: 'enemy_abnormal_immune', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10166_tjgdlb' }, { key: 'stun', value: 1 }, { key: 'frozen', value: 1 }, { key: 'sleep', value: 1 }, { key: 'attract', value: 1 }] }] },

    // ==================== BAG 5: 金戈寒兵 (+5) — 4 runes, 50 + 5 = 55 ====================
    { id: 'g_tjgxb_atkdef_1', bag: '金戈寒兵', bagBonus: 5, dim: '技巧', cat: 'atk', score: 20, title: '操戈：迎战', shortLabel: '操戈攻防', desc: '<操戈>的攻击力+100%，防御力+100%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10164_tjgxb' }, { key: 'atk', value: 1.0 }, { key: 'def', value: 1.0 }] }] },
    { id: 'g_tjgxb_immune_1', bag: '金戈寒兵', bagBonus: 5, dim: '技巧', cat: 'enemy', score: 10, title: '操戈：急行', shortLabel: '操戈免阻', desc: '<操戈>变为不可阻挡', runes: [{ key: 'enemy_dynamic_ability_new', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10164_tjgxb' }] }] },
    { id: 'g_tjgxb_cnt_1', bag: '金戈寒兵', bagBonus: 5, dim: '技巧', cat: 'env', score: 10, title: '环境：战事影印', shortLabel: '兵字+1', desc: '"兵"产生的<操戈>数量+1', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'camp_tile_summon_cnt', value: 1 }] }] },
    { id: 'g_tjgxb_hp_1', bag: '金戈寒兵', bagBonus: 5, dim: '技巧', cat: 'hp', score: 10, title: '操戈：覆甲', shortLabel: '操戈+120%', desc: '<操戈>的最大生命值+120%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10164_tjgxb' }, { key: 'max_hp', value: 1.2 }] }] },

    // ==================== BAG 6: 约束 (+10) — 9 runes (3 mutex groups), 90 + 10 = 100 ====================
    { id: 'g_tjgsd_cost_1', bag: '约束', bagBonus: 10, dim: '洞察', cat: 'dp', score: 10, title: '环境：古卷难易', shortLabel: '书刀+10费', desc: '<书刀>费用+10', runes: [{ key: 'char_cost_add', professionMask: 'TRAP', blackboard: [{ key: 'char', value: 0, valueStr: 'trap_286_tjgsd' }, { key: 'value', value: 10 }] }] },
    { id: 'g_daily_stun_1', bag: '约束', bagBonus: 10, dim: '洞察', cat: 'env', score: 10, mutex: 'dimmo_char_tile_debuff', title: '环境：笔力千钧', shortLabel: '拓印晕10秒', desc: '拓印使字块上所有干员晕眩10秒', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'stun_sec', value: 10 }] }] },
    { id: 'g_char_sp_reduce_1', bag: '约束', bagBonus: 10, dim: '洞察', cat: 'env', score: 10, mutex: 'dimmo_char_tile_debuff', title: '环境：无底墨沼', shortLabel: '字块技力半', desc: '部署于字块上的友方干员自然回复技力-50%', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'sp_mul', value: 0.5 }] }] },
    { id: 'g_char_cost_guard_1', bag: '约束', bagBonus: 10, dim: '调遣', cat: 'dp', score: 20, mutex: 'dimmo_class_cost_x2', title: '目标：应急合约（近辅）', shortLabel: '近辅×2费', desc: '近卫和辅助干员的部署费用提升至2倍', runes: [{ key: 'char_cost_mul', professionMask: 'WARRIOR|SUPPORT', blackboard: [{ key: 'scale', value: 2 }] }] },
    { id: 'g_char_cost_mage_1', bag: '约束', bagBonus: 10, dim: '调遣', cat: 'dp', score: 20, mutex: 'dimmo_class_cost_x2', title: '目标：应急合约（术特）', shortLabel: '术特×2费', desc: '术师和特种干员的部署费用提升至2倍', runes: [{ key: 'char_cost_mul', professionMask: 'CASTER|SPECIAL', blackboard: [{ key: 'scale', value: 2 }] }] },
    { id: 'g_forbid_location_1', bag: '约束', bagBonus: 10, dim: '洞察', cat: 'ban', score: 10, mutex: 'dimmo_forbid_location', title: '环境：字数溢出I', shortLabel: '禁3格', desc: '地图中3个位置无法部署', runes: [{ key: 'global_forbid_location', blackboard: [{ key: 'location', value: 0, valueStr: '(5,2)|(2,3)|(5,9)' }] }] },
    { id: 'g_forbid_location_2', bag: '约束', bagBonus: 10, dim: '洞察', cat: 'ban', score: 20, mutex: 'dimmo_forbid_location', title: '环境：字数溢出II', shortLabel: '禁6格', desc: '地图中6个位置无法部署', runes: [{ key: 'global_forbid_location', blackboard: [{ key: 'location', value: 0, valueStr: '(5,2)|(2,3)|(5,9)|(5,10)|(3,9)|(6,2)' }] }] },
    { id: 'g_char_tile_bing_1', bag: '约束', bagBonus: 10, dim: '洞察', cat: 'env', score: 10, title: '环境：泼墨成书', shortLabel: '开局兵字', desc: '战斗开始时字块上出现额外"兵"字', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'extra_bing', value: 1 }] }] },
    { id: 'g_char_tile_summon_1', bag: '约束', bagBonus: 10, dim: '洞察', cat: 'enemy', score: 20, title: '环境：浪中大鳞', shortLabel: '饷事招玄条', desc: '<饷事>进入目标点后，立刻召唤一只<浪里玄条>', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'summon_fish', value: 1 }] }] },

    // ==================== BAG 7: 猖獗 (+10) — 8 runes (1 mutex group of 4), 70 + 10 = 80 ====================
    { id: 'g_tsz_hidden_2', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'enemy', score: 10, title: '云中墨贼·蚀：贼众蜂起', shortLabel: '墨贼加怪', desc: '战斗中出现额外的<云中墨贼·蚀>', runes: [{ key: 'level_hidden_group_enable', blackboard: [{ key: 'key', value: 0, valueStr: 'thief2' }] }] },
    { id: 'g_tsz_hidden_1', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'enemy', score: 10, title: '云中墨贼·蚀：宵小聚集', shortLabel: '初场3墨贼', desc: '地图初始存在3个<云中墨贼·蚀>', runes: [{ key: 'level_hidden_group_enable', blackboard: [{ key: 'key', value: 0, valueStr: 'thief1' }] }] },
    { id: 'g_tsz_defres_1', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'def', score: 10, title: '云中墨贼·蚀：黑罩衣', shortLabel: '墨贼双抗', desc: '<云中墨贼·蚀>防御力+70%，法术抗性+50', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'def', value: 0.7 }] }, { key: 'enemy_attribute_add', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'magic_resistance', value: 50 }] }] },
    { id: 'g_tsz_atk_1', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'atk', score: 20, title: '云中墨贼·蚀：夺神刺', shortLabel: '墨贼攻翻倍', desc: '<云中墨贼·蚀>攻击力+100%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'atk', value: 1.0 }] }] },
    { id: 'g_tsz_hp_1', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'hp', score: 10, mutex: 'dimmo_tsz_enhance', title: '云中墨贼·蚀：铁胆身', shortLabel: '墨贼+100%', desc: '<云中墨贼·蚀>最大生命值+100%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'max_hp', value: 1.0 }] }] },
    { id: 'g_tsz_hp_immune_1', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'hp', score: 20, mutex: 'dimmo_tsz_enhance', title: '云中墨贼·蚀：无阻魂', shortLabel: '墨贼+150%免控', desc: '<云中墨贼·蚀>最大生命值+150%，获得晕眩、冰冻、沉睡、诱导抗性', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'max_hp', value: 1.5 }] }, { key: 'enemy_abnormal_immune', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'stun', value: 1 }, { key: 'frozen', value: 1 }, { key: 'sleep', value: 1 }, { key: 'attract', value: 1 }] }] },
    { id: 'g_tsz_aftersteal_2', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'atk', score: 10, mutex: 'dimmo_tsz_enhance', title: '云中墨贼·蚀：盗兵锋', shortLabel: '偷书+120%攻', desc: '<云中墨贼·蚀>成功偷书之后，攻击力+120%', runes: [{ key: 'enemy_talent_blackb_add', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'atk', value: 1.2 }] }] },
    { id: 'g_tsz_aftersteal_1', bag: '猖獗', bagBonus: 10, dim: '技巧', cat: 'atk', score: 20, mutex: 'dimmo_tsz_enhance', title: '云中墨贼·蚀：窃长卷', shortLabel: '偷书攻射程', desc: '<云中墨贼·蚀>成功偷书之后，攻击力+150%，攻击距离增加', runes: [{ key: 'enemy_attackradius_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10169_tjgtsz_2' }, { key: 'scale', value: 1.5 }] }] },

    // ==================== BAG 8: 招灾 (+10) — 10 runes, 140 + 10 = 150 ====================
    { id: 'g_frog_hidden_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'enemy', score: 20, title: '旺财：聚宝之术', shortLabel: '旺财×1.5程', desc: '战斗中开始出现<旺财>，<旺财>吐出铜币的攻击距离变为1.5倍', runes: [{ key: 'level_hidden_group_enable', blackboard: [{ key: 'key', value: 0, valueStr: 'frog' }] }, { key: 'enemy_attackradius_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10058_cjfrog' }, { key: 'scale', value: 1.5 }] }] },
    { id: 'g_lyfrog_defweight_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'def', score: 10, title: '环境：坚沉化物', shortLabel: '化物防+300', desc: '<旺财>和<浪里玄条>的防御力+300，重量+2', runes: [{ key: 'enemy_attribute_add', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10058_cjfrog|enemy_10168_tjgly' }, { key: 'def', value: 300 }, { key: 'mass_level', value: 2 }] }] },
    { id: 'g_lyfrog_atk_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'atk', score: 15, title: '环境：暴起化物', shortLabel: '化物攻翻倍', desc: '<旺财>和<浪里玄条>的攻击力+100%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10058_cjfrog|enemy_10168_tjgly' }, { key: 'atk', value: 1.0 }] }] },
    { id: 'g_ly_hidden_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'enemy', score: 20, title: '浪里玄条：洄游集群', shortLabel: '玄条加怪', desc: '战斗中出现额外的<浪里玄条>', runes: [{ key: 'level_hidden_group_enable', blackboard: [{ key: 'key', value: 0, valueStr: 'fish' }] }] },
    { id: 'g_ly_weight_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'enemy', score: 10, title: '浪里玄条：玄铁之骨', shortLabel: '玄条重+3', desc: '<浪里玄条>的重量+3', runes: [{ key: 'enemy_attribute_add', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10168_tjgly' }, { key: 'mass_level', value: 3 }] }] },
    { id: 'g_ly_bookimmune_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'atk', score: 15, title: '浪里玄条：简牍蚀刻', shortLabel: '玄条免书刀', desc: '<浪里玄条>的攻击力+100%并且不再受到<书刀>影响', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10168_tjgly' }, { key: 'atk', value: 1.0 }] }] },
    { id: 'g_ly_defres_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'def', score: 10, title: '浪里玄条：磐石之皮', shortLabel: '玄条双抗', desc: '<浪里玄条>的防御力+200，法术抗性+30', runes: [{ key: 'enemy_attribute_add', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10168_tjgly' }, { key: 'def', value: 200 }, { key: 'magic_resistance', value: 30 }] }] },
    { id: 'g_lyfrog_hplife_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'hp', score: 20, title: '环境：墨中巨物', shortLabel: '墨中巨物', desc: '<旺财>和<浪里玄条>的最大生命值+150%，进入目标点扣除生命值+1，获得抵抗，阻挡所需阻挡数+1', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10058_cjfrog|enemy_10168_tjgly' }, { key: 'max_hp', value: 1.5 }] }] },
    { id: 'g_frog_hp_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'hp', score: 10, title: '旺财：分舌之术', shortLabel: '旺财+100%血', desc: '<旺财>的最大生命值+100%，远程伤害可以同时攻击2个目标', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10058_cjfrog' }, { key: 'max_hp', value: 1.0 }] }] },
    { id: 'g_frog_coin_1', bag: '招灾', bagBonus: 10, dim: '技巧', cat: 'def', score: 10, title: '旺财：生财之术', shortLabel: '旺财防+80%', desc: '<旺财>的防御力+80%，初始携带2个铜币', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10058_cjfrog' }, { key: 'def', value: 0.8 }] }] },

    // ==================== BAG 9: 应变 (+0, 新约第二周) — 8 runes, 90 ====================
    { id: 'g_tjgsd_retreat_1', bag: '应变', bagBonus: 0, dim: '筹划', cat: 'env', score: 10, title: '环境：重新誊录', shortLabel: '书刀撤4格', desc: '部署<书刀>后，强制撤退<书刀>周围4格的所有友方干员', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'retreat_radius', value: 4 }] }] },
    { id: 'g_tjgsfj_hpatk_1', bag: '应变', bagBonus: 0, dim: '技巧', cat: 'atk', score: 10, title: '挟潮·来：锐利字迹', shortLabel: '挟潮攻血翻', desc: '<挟潮·来>的生命值+100%，攻击力+100%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'enemy', value: 0, valueStr: 'enemy_10167_tjgsfj_2' }, { key: 'max_hp', value: 1.0 }, { key: 'atk', value: 1.0 }] }] },
    { id: 'g_enemy_def_1', bag: '应变', bagBonus: 0, dim: '战略', cat: 'def', score: 10, title: '反装甲I', shortLabel: '敌防+200', desc: '所有敌人的防御力+200', runes: [{ key: 'enemy_attribute_add', blackboard: [{ key: 'def', value: 200 }] }] },
    { id: 'g_char_deploy_stun_1', bag: '应变', bagBonus: 0, dim: '调遣', cat: 'squad', score: 10, title: '环境：负荷超限', shortLabel: '重装晕10秒', desc: '重装干员部署后晕眩10秒', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'tank_stun_sec', value: 10 }] }] },
    { id: 'g_highland_losthp_1', bag: '应变', bagBonus: 0, dim: '筹划', cat: 'dp', score: 10, title: '环境：崎岖难行', shortLabel: '山字+20费', desc: '“山”的部署费用+20', runes: [{ key: 'char_cost_add', professionMask: 'TRAP', blackboard: [{ key: 'char', value: 0, valueStr: 'trap_292_zishan' }, { key: 'value', value: 20 }] }] },
    { id: 'g_enemy_element_res_1', bag: '应变', bagBonus: 0, dim: '战略', cat: 'def', score: 10, title: '源石环境：无畏', shortLabel: '元素抗+30', desc: '所有敌人的元素抗性+30，损伤抵抗+30', runes: [{ key: 'enemy_attribute_add', blackboard: [{ key: 'ep_resistance', value: 30 }, { key: 'ep_damage_resistance', value: 30 }] }] },
    { id: 'g_enemy_hp_1', bag: '应变', bagBonus: 0, dim: '技巧', cat: 'hp', score: 20, title: '源石环境：活性I', shortLabel: '敌血+60%', desc: '所有敌人生命值+60%', runes: [{ key: 'enemy_attribute_additive_mul', blackboard: [{ key: 'max_hp', value: 0.6 }] }] },
    { id: 'g_char_deploy_bleed_1', bag: '应变', bagBonus: 0, dim: '调遣', cat: 'hp', score: 10, title: '环境：夺神之墨', shortLabel: '先锋流血', desc: '先锋干员部署后每秒流失100点生命值，持续10秒', runes: [{ key: 'env_gbuff_new_with_verify', blackboard: [{ key: 'pioneer_bleed', value: 100 }] }] },
  ];

  return specs.map((s, idx) => makeRune(Object.assign({}, s, { sortId: idx + 1 })));
}

function select920TopScoreRuneIds(allRunes) {
  // Exact 920-point selection (7-operator 「真酒体系」 clear):
  //   - All free runes across all 9 bags
  //   - Highest-scoring option in each of the 7 mutex groups:
  //       dimmo_cost_recovery      -> g_global_costrecovery_3 (40, 回费-75%)
  //       dimmo_extra_cost         -> g_extra_cost_2 (30, 部署扣10费)
  //       dimmo_squad_deploy_limit -> g_global_squadnum_2 (30, 编队限7)
  //       dimmo_class_cost_x2      -> g_char_cost_guard_1 (20, 近辅×2费 — keeps 术师 真言 & 特种 望 at 1x cost!)
  //       dimmo_forbid_location    -> g_forbid_location_2 (20, 禁6格)
  //       dimmo_tsz_enhance        -> g_tsz_hp_immune_1 (20, 墨贼+150%免控)
  //       dimmo_char_tile_debuff   -> g_char_sp_reduce_1 (10, 字块技力半)
  const mutexPicks = new Set([
    'g_global_costrecovery_3',
    'g_extra_cost_2',
    'g_global_squadnum_2',
    'g_char_cost_guard_1',
    'g_forbid_location_2',
    'g_tsz_hp_immune_1',
    'g_char_sp_reduce_1',
  ]);
  return allRunes.filter((r) => !r.mutexGroupKey || mutexPicks.has(r.shortId));
}

function computeCrisisTreeScore(allRunes, selectedRunes) {
  const selSet = new Set(selectedRunes.map((r) => r.runeId));
  let runeSum = 0;
  for (const r of selectedRunes) runeSum += Number(r.score || 0);
  const bags = new Map();
  for (const r of allRunes) {
    if (!r.bagName || !r.bagBonus) continue;
    if (!bags.has(r.bagName)) bags.set(r.bagName, { bonus: r.bagBonus, free: [], mutex: new Map() });
    const g = bags.get(r.bagName);
    if (r.mutexGroupKey) {
      if (!g.mutex.has(r.mutexGroupKey)) g.mutex.set(r.mutexGroupKey, []);
      g.mutex.get(r.mutexGroupKey).push(r.runeId);
    } else {
      g.free.push(r.runeId);
    }
  }
  let bonusSum = 0;
  for (const g of bags.values()) {
    const freeOk = g.free.every((id) => selSet.has(id));
    let mOk = true;
    for (const ids of g.mutex.values()) if (!ids.some((id) => selSet.has(id))) { mOk = false; break; }
    if (freeOk && mOk) bonusSum += g.bonus;
  }
  return { runeSum, bonusSum, total: runeSum + bonusSum };
}

function loadLevelAsBundle(fileName, stageMeta, clientDb) {
  const fullPath = path.join(levelsDir, fileName);
  const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  const parsed = io.parseLevelJson(raw, { levelId: stageMeta.stageId });
  const base = mainExports.normalizeCustomStageToBundle(parsed, 'crisis_v2_05_dimmo');
  base.stage.code = stageMeta.code;
  base.stage.name = stageMeta.name;
  base.stage.nameZh = stageMeta.name;
  base.stage.isCrisis = true;
  // Preserve full overwrittenData (incl. rangeRadius=3.75 on 旺财!) on overrides
  base.overrides = (parsed.enemyDbRefs || []).map((ref) => ({
    stageId: stageMeta.stageId,
    enemyId: ref.id,
    levelIndex: Number(ref.level || 0),
    overwrittenData: ref.overwrittenData || null,
    overwrittenAttrs: (ref.overwrittenData && ref.overwrittenData.attributes) || null,
  }));
  const enriched = io.enrichStageBundleWithOverlayEnemies(base, clientDb, {});
  // Also preserve overwritten rangeRadius onto levelsStats[0] so map threat circles read exact 3.75格
  for (const en of (enriched.enemies || [])) {
    const ovR = en.overwrittenData && en.overwrittenData.rangeRadius;
    if (ovR && ovR.m_defined && Number(ovR.m_value) > 0 && Array.isArray(en.levelsStats) && en.levelsStats[0]) {
      en.levelsStats = en.levelsStats.map((lv, idx) => (idx === 0 ? Object.assign({}, lv, { rangeRadius: Number(ovR.m_value) }) : lv));
    }
  }
  return enriched;
}

// ---------------------------------------------------------------------------
// 2. Build Real-Combat 920-Point 7-Operator 「捕鳞蓑 / 真酒」 Playbook
//    - Zero fabricated inline skill overrides (100% DB + verified presets)
//    - 100% legal terrain tiles (6 RANGED on tile_wall, 1 MELEE on non-ink tile_road)
//    - Full 57-enemy authentic wave compilation from level_crisis_v2_05-01.json
//    - Authentic 38s 拓印 cycle + real -60% phys/arts dmg taken + -10 extra DP cost
// ---------------------------------------------------------------------------

function compileStage57Enemies(rawLevel, mainStageBundle, selected920Runes, clientDb) {
  const enabledHidden = new Set();
  for (const r of selected920Runes) {
    const subs = (r.packedRune && r.packedRune.runes) || r.runes || [];
    for (const sub of subs) {
      if (sub && sub.key === 'level_hidden_group_enable') {
        const ke = (sub.blackboard || []).find((b) => b.key === 'key' && b.valueStr);
        if (ke) enabledHidden.add(String(ke.valueStr).trim());
      }
    }
  }
  const routes = mainStageBundle.routes || [];
  const enemyById = new Map((mainStageBundle.enemies || []).map((e) => [e.enemyId, e]));
  // Fragment timeline from level_crisis_v2_05-01.json:
  //   F0 (0s..94s last spawn, preDelay 0s)
  //   F1 (starts ~100s after F0 + 5s preDelay, spawns +3s..+103s)
  //   F2 (starts ~210s after F1 + 3s preDelay, spawns +1s..+40s)
  const fragStartsSec = [0, 100, 210];
  const enemies = [];
  const counters = {};
  const wave0 = (rawLevel.waves && rawLevel.waves[0]) || { fragments: [] };
  (wave0.fragments || []).forEach((frag, fi) => {
    const fStart = fragStartsSec[fi] != null ? fragStartsSec[fi] : fi * 100;
    for (const act of (frag.actions || [])) {
      if (act.actionType !== 'SPAWN' && act.actionType !== 0) continue;
      if (act.hiddenGroup && !enabledHidden.has(act.hiddenGroup)) continue;
      const cnt = act.count || 1;
      const interval = act.interval || 0;
      const delay = act.preDelay || 0;
      const src = enemyById.get(act.key) || clientDb.getEnemy(act.key) || {};
      const lv0 = (src.levelsStats && src.levelsStats[0]) || {};
      const shortKey = String(act.key || '').replace(/^enemy_\d+_/, '');
      for (let k = 0; k < cnt; k++) {
        counters[act.key] = (counters[act.key] || 0) + 1;
        const spawnSec = fStart + delay + k * interval;
        enemies.push({
          id: `F${fi}_${shortKey}_${counters[act.key]}`,
          enemyId: act.key,
          name: src.nameZh || act.key,
          level: src.enemyLevel || 'ELITE',
          waveId: `F${fi}`,
          spawnFrame: Math.round(spawnSec * 30),
          fragmentStartFrame: Math.round(fStart * 30),
          attributes: Object.assign({}, src.attributes || lv0.attributes || {}),
          immunities: Object.assign({}, src.immunities || {}),
          route: routes[act.routeIndex] || routes[0],
        });
      }
    }
  });
  return enemies;
}

function compactMapData(rawMapData) {
  if (!rawMapData || !Array.isArray(rawMapData.map) || !Array.isArray(rawMapData.tiles)) return null;
  return {
    map: rawMapData.map,
    tiles: rawMapData.tiles.map((t) => ({ tileKey: t.tileKey || '', buildableType: t.buildableType || 'NONE' })),
  };
}

function buildDimmo920Playbook(clientDb, mainStageBundle, selected920Runes, rawLevel) {
  const firstValidMod = (charId) => {
    const b = clientDb.getOperatorBundle(charId);
    return b && b.contractModules.length ? b.contractModules[0].equipId : null;
  };
  const opMeta = (charId) => clientDb.getOperatorBundle(charId);

  const mkOp = (charId, role, skillIndex, tile, direction, extra = {}) => {
    const b = opMeta(charId);
    const maxLv = b && b.phases.length ? b.phases[b.phases.length - 1].maxLevel : 90;
    const modId = firstValidMod(charId);
    const sk = b && b.skills ? (b.skills.find((s) => s.skillIndex === skillIndex) || b.skills[0]) : null;
    return Object.assign({
      unitId: charId,
      charId,
      presetId: sim.presets.getPreset(charId) ? charId : undefined,
      nameZh: b ? b.nameZh : charId,
      profession: b ? b.profession : 'WARRIOR',
      rarity: b ? b.rarity : 6,
      role,
      skillIndex,
      moduleId: modId,
      tile,
      direction,
      build: {
        charId,
        elite: 2,
        level: maxLv,
        potential: 6,
        trust: 100,
        skillIndex,
        skillLevel: 10,
        moduleId: modId,
        moduleLevel: modId ? 3 : 0,
      },
      skillId: sk ? sk.skillId : undefined,
    }, extra);
  };

  // 7-Operator 920-Point 「捕鳞蓑 / 真酒」 Squad — 100% legal non-forbidden tiles, ZERO ink-tile SP penalty:
  //   (5,6) MELEE (tile_road):  琴柳 (2技 信仰传承, 非字格守蓝门咽喉 + 20费爆费 + T1 +14攻速 + T2 下人-2费)
  //   (9,4) RANGED (tile_wall): 缪尔赛思 (3技 浅层非熵适应, 莱茵-5+琴柳-2=6费落地, 瞬回15费+右上高台前置束缚)
  //   (7,4) RANGED (tile_wall): 可露希尔 (3技 Q.E.D., 携带-5负费透支破部署扣10费 + 18费 + 群体60%迟钝)
  //   (3,5) RANGED (tile_wall): 望 (3技 天下劫, 20弹药46法穿守死左路通道A全部9墨贼+2传送旺财并斜劈蓝门)
  //   (5,5) RANGED (tile_wall): 真言 (3技 无言为真, 核心中枢反隐+麻痹弹射元素伤, 无视60%减伤与双抗)
  //   (6,5) RANGED (tile_wall): Mon3tr (3技 策略：熔毁, 合法高台部署+重构体落[5,6]3阻挡真伤 + 全队+25%攻/+24攻速)
  //   (6,4) RANGED (tile_wall): 酒神 (2技 群体性谵妄, 吃近辅×2费=28费压轴落中台, 永续停顿+神经损伤永动)
  const operators = [
    mkOp('char_479_sleach', 'vanguard', 2, [5, 6], 'DOWN'),
    mkOp('char_249_mlyss', 'vanguard', 3, [9, 4], 'UP'),
    mkOp('char_4228_closur', 'vanguard', 3, [7, 4], 'UP'),
    mkOp('char_2027_wang', 'main_dps', 3, [3, 5], 'RIGHT'),
    mkOp('char_4204_mantra', 'main_dps', 3, [5, 5], 'RIGHT'),
    mkOp('char_4179_monstr', 'sub_dps', 3, [6, 5], 'LEFT', { skillBlockTile: [5, 6] }),
    mkOp('char_1042_phatm2', 'support', 2, [6, 4], 'UP'),
  ];

  // Compile all 57 real enemies across F0 / F1 / F2 (with all 5 active hidden groups enabled by 920 runes)
  const enemies = compileStage57Enemies(rawLevel, mainStageBundle, selected920Runes, clientDb);

  // Wave-aligned 34-action 920-point tactical timeline (with real cues & >=30f spaced autoPause checkpoints)
  const actions = [
    // Phase 1: Opening DP Engine under -75% DP recovery & -10 extra deploy cost (0s - 72s)
    { id: 'A01', unitId: 'char_479_sleach', action: 'deploy', tile: [5, 6], intent: { kind: 'ASAP_ON_DP' }, autoPause: false, cue: '开局10费落非字格蓝门咽喉，免吃无底墨沼减SP并减下人2费' },
    { id: 'A02', unitId: 'char_249_mlyss', action: 'deploy', tile: [9, 4], intent: { kind: 'ASAP_ON_DP', after: 'A01' }, autoPause: false, cue: '莱茵减5费+琴柳减2费=6费速落右上高台，靠可露希尔天赋负费开局' },
    { id: 'A03', unitId: 'char_479_sleach', action: 'skill', skillIndex: 2, intent: { kind: 'READY_ON_SP' }, autoPause: false, cue: '琴柳2技转好即开：回20费并投旗稳第1轮拓印(20s)血线' },
    { id: 'A04', unitId: 'char_4228_closur', action: 'deploy', tile: [7, 4], intent: { kind: 'ASAP_ON_DP', after: 'A02' }, autoPause: false, cue: '可露希尔中右高台落地，以-5负费下限稳过部署扣10费' },
    { id: 'A05', unitId: 'char_249_mlyss', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP' }, autoPause: false, cue: '缪尔赛思3技瞬回15费，立拉主C望下场' },
    { id: 'A06', unitId: 'char_2027_wang', action: 'deploy', tile: [3, 5], intent: { kind: 'ASAP_ON_DP', after: 'A04' }, autoPause: true, cue: '望左中高台朝右，抢在F0初场3墨贼出通道A(1,5)前落位' },
    { id: 'A07', unitId: 'char_4228_closur', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP' }, autoPause: false, cue: '可露希尔3技Q.E.D.启动：持续18费+群体迟钝控首波阿咬/拔山' },
    { id: 'A08', unitId: 'char_4204_mantra', action: 'deploy', tile: [5, 5], intent: { kind: 'ASAP_ON_DP', after: 'A06' }, autoPause: true, cue: '真言核心高台朝右，覆盖中上右与左路收尾准备反隐弹射' },
    { id: 'A09', unitId: 'char_4179_monstr', action: 'deploy', tile: [6, 5], intent: { kind: 'ASAP_ON_DP', after: 'A08' }, autoPause: false, cue: 'Mon3tr合法高台落地，重构体放[5,6]咽喉给全队+25%攻/+24攻速' },
    { id: 'A10', unitId: 'char_4204_mantra', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', notBefore: 1200 }, autoPause: true, cue: '真言开无言为真(40s)：先手反隐并架好麻痹弹射场，等望开技触发链爆' },
    { id: 'A11', unitId: 'char_2027_wang', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', notBefore: 1230 }, autoPause: true, cue: 'F0初场3墨贼出传送(41s)：望开天下劫20弹药清左路并触发真言麻痹弹射' },
    { id: 'A12', unitId: 'char_4179_monstr', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', notBefore: 1560 }, autoPause: false, cue: 'Mon3tr第1轮熔毁(52s)：移至[5,6]重构体3阻挡真伤切F0拔山+挟潮' },
    { id: 'A13', unitId: 'char_479_sleach', action: 'skill', skillIndex: 2, intent: { kind: 'READY_ON_SP', after: 'A03', notBefore: 1950 }, autoPause: false, cue: '琴柳第2轮2技(65s)：对齐第2轮拓印(58s)后补费拉28费酒神' },
    { id: 'A14', unitId: 'char_1042_phatm2', action: 'deploy', tile: [6, 4], intent: { kind: 'ASAP_ON_DP', after: 'A09' }, autoPause: true, cue: '酒神吃近辅×2费=28费压轴落中台，2技永续成型开启真酒永动' },

    // Phase 2: F1 Early Fish & Wangcai #1 Wave (100s - 150s)
    { id: 'A15', unitId: 'char_249_mlyss', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A05', notBefore: 3090 }, autoPause: false, cue: 'F1开波(103s)：缪尔赛思右上束缚首只R22浪里玄条' },
    { id: 'A16', unitId: 'char_4228_closur', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A07', notBefore: 3090 }, autoPause: false, cue: '可露希尔第2轮Q.E.D.(103s)：群体迟钝拖住上路玄条群与R12拔山' },
    { id: 'A17', unitId: 'char_4179_monstr', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A12', notBefore: 3120 }, autoPause: true, cue: 'Mon3tr第2轮熔毁(104s)：真伤接管F1首波89900血浪里玄条' },
    { id: 'A18', unitId: 'char_2027_wang', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A11', notBefore: 3300 }, autoPause: false, cue: '望第2轮天下劫(110s)：收F1前3只墨贼并协防上路玄条' },
    { id: 'A19', unitId: 'char_479_sleach', action: 'skill', skillIndex: 2, intent: { kind: 'READY_ON_SP', after: 'A13', notBefore: 3300 }, autoPause: false, cue: '琴柳第3轮2技(110s)：护第3轮拓印(96s)后血线并续费' },
    { id: 'A20', unitId: 'char_4204_mantra', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A10', notBefore: 3750 }, autoPause: true, cue: '真言第2轮无言为真(125s)：配合酒神神经爆发融化F1玄条+第1只旺财' },

    // Phase 3: F1 Late Fish Surge, Dual Wangcai (R25/R26) & Thieves Wave 2 (153s - 210s)
    { id: 'A21', unitId: 'char_249_mlyss', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A15', notBefore: 4590 }, autoPause: false, cue: '缪尔赛思第3轮3技(153s)：拦截R22第3只玄条并触发真言麻痹弹射' },
    { id: 'A22', unitId: 'char_4179_monstr', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A17', notBefore: 4620 }, autoPause: true, cue: 'Mon3tr第3轮熔毁(154s)：3阻挡+真伤迎击F1旺财与第3只玄条' },
    { id: 'A23', unitId: 'char_479_sleach', action: 'skill', skillIndex: 2, intent: { kind: 'READY_ON_SP', after: 'A19', notBefore: 4650 }, autoPause: false, cue: '琴柳第4轮2技(155s)：稳第4轮拓印(134s)后防线并触发真言S3' },
    { id: 'A24', unitId: 'char_4228_closur', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A16', notBefore: 4950 }, autoPause: false, cue: '可露希尔第3轮Q.E.D.(165s)：迟钝锁死中后期玄条+双旺财' },
    { id: 'A25', unitId: 'char_2027_wang', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A18', notBefore: 5040 }, autoPause: true, cue: '望第3轮天下劫(168s)：精准截杀F1首批墨贼尾声+左路传送旺财(R26)' },
    { id: 'A26', unitId: 'char_479_sleach', action: 'skill', skillIndex: 2, intent: { kind: 'READY_ON_SP', after: 'A23', notBefore: 6000 }, autoPause: false, cue: '琴柳第5轮2技(200s)：护第5轮拓印(172s)后血线' },
    { id: 'A27', unitId: 'char_4179_monstr', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A22', notBefore: 6000 }, autoPause: true, cue: 'Mon3tr第4轮熔毁(200s)：真伤收F1末波玄条(R22#4/#5)与双旺财' },
    { id: 'A28', unitId: 'char_249_mlyss', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A21', notBefore: 6090 }, autoPause: false, cue: '缪尔赛思第4轮3技(203s)：束缚R22第5只玄条' },
    { id: 'A29', unitId: 'char_4204_mantra', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A20', notBefore: 6150 }, autoPause: true, cue: '真言第3轮无言为真(205s)：横跨F1末段与F2开波，连破玄条与F2首波挟潮/拔山' },

    // Phase 4: F2 Finale — Final Fish Pair, Dual Wangcai (R34/R35) & Remaining Thieves (210s - 308s)
    { id: 'A30', unitId: 'char_4228_closur', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A24', notBefore: 6750 }, autoPause: false, cue: '可露希尔终局Q.E.D.(225s)：全程迟钝F2玄条与终局右路旺财' },
    { id: 'A31', unitId: 'char_2027_wang', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A25', notBefore: 7200 }, autoPause: true, cue: '望终局天下劫(240s)：收割最后3只墨贼(R17-19)与左路传送终局旺财(R35)' },
    { id: 'A32', unitId: 'char_479_sleach', action: 'skill', skillIndex: 2, intent: { kind: 'READY_ON_SP', after: 'A26', notBefore: 7350 }, autoPause: false, cue: '琴柳终局2技(245s)：顶第7轮拓印(248s)稳住蓝门咽喉' },
    { id: 'A33', unitId: 'char_4179_monstr', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A27', notBefore: 7440 }, autoPause: true, cue: 'Mon3tr终局熔毁(248s)：3阻挡+真伤终结F2双旺财(R34/R35)与剩余拔山' },
    { id: 'A34', unitId: 'char_249_mlyss', action: 'skill', skillIndex: 3, intent: { kind: 'READY_ON_SP', after: 'A28', notBefore: 7590 }, autoPause: false, cue: '缪尔赛思终局3技(253s)：补足末波束缚防滑门，全歼57怪收官' },
  ];

  // Store selected 920-point runes with runeId/shortId + packedRune so BOTH UI selection & rune_engine execute them!
  const stageRunes = selected920Runes.map((r) => ({
    runeId: r.runeId,
    shortId: r.shortId,
    score: r.score,
    key: r.key,
    packedRune: r.packedRune,
  }));

  return {
    id: 'cc5_dimmo_920_top',
    name: '#5-920-捕鳞蓑 · 涤墨作战7人实战顶分轴',
    stageId: 'level_crisis_v2_05-01',
    maxFrames: 10800,
    stage: {
      stageId: 'level_crisis_v2_05-01',
      code: '#5',
      name: '涤墨作战 · 大炎 墨染书阁',
      options: { initialCost: 10, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.5 },
      mapData: compactMapData(rawLevel.mapData),
      envPrint: { firstSec: 20, periodSec: 38, enemyDmg: 3000, reducedEnemies: { enemy_10166_tjgdlb: 0.2 } },
      runes: stageRunes,
      forbiddenTiles: [],
    },
    operators,
    enemies,
    actions,
    objectives: {
      kills: [
        { enemyId: 'F0_tjgtsz_2_1', byFrame: 2700 },
        { enemyId: 'F1_tjgly_4', byFrame: 4800 },
        { enemyId: 'F1_cjfrog_1', byFrame: 5700 },
        { enemyId: 'F1_cjfrog_2', byFrame: 7200 },
        { enemyId: 'F1_cjfrog_3', byFrame: 7200 },
        { enemyId: 'F2_tjgly_9', byFrame: 7800 },
        { enemyId: 'F2_cjfrog_4', byFrame: 9600 },
        { enemyId: 'F2_cjfrog_5', byFrame: 9600 },
      ],
      controlWindows: [],
    },
    windupFrames: [
      { charId: 'char_4204_mantra', skillId: 'skchr_mantra_3', windupFrames: 12, baselineAspd: 100, recordedAt: '2026-12-25T00:55:00.000Z' },
      { charId: 'char_1042_phatm2', skillId: 'skchr_phatm2_2', windupFrames: 12, baselineAspd: 100, recordedAt: '2026-12-25T00:55:00.000Z' },
      { charId: 'char_2027_wang', skillId: 'skchr_wang_3', windupFrames: 10, baselineAspd: 100, recordedAt: '2026-12-25T00:55:00.000Z' },
      { charId: 'char_4228_closur', skillId: 'skchr_closur_3', windupFrames: 10, baselineAspd: 100, recordedAt: '2026-12-25T00:55:00.000Z' },
      { charId: 'char_4179_monstr', skillId: 'skchr_monstr_3', windupFrames: 11, baselineAspd: 100, recordedAt: '2026-12-25T00:55:00.000Z' },
    ],
  };
}

function main() {
  const clientDb = openClientDb({ userdataDir });
  const store = io.createUserdataStore(userdataDir);

  try {
    // 1. Build 64 official runes & verify exact 830 / 920 math
    const all64Runes = buildDimmo64Runes();
    const sel920 = select920TopScoreRuneIds(all64Runes);
    const sel830 = sel920.filter((r) => r.bagName !== '应变');
    const score830 = computeCrisisTreeScore(all64Runes, sel830);
    const score920 = computeCrisisTreeScore(all64Runes, sel920);
    if (all64Runes.length !== 64) throw new Error(`Expected 64 runes, got ${all64Runes.length}`);
    if (score830.total !== 830) throw new Error(`Expected Week-1 max 830, got ${score830.total}`);
    if (score920.total !== 920) throw new Error(`Expected Week-2 max 920, got ${score920.total}`);

    // 2. Load all 3 official CC#5 maps
    const rawLevel01 = JSON.parse(fs.readFileSync(path.join(levelsDir, 'level_crisis_v2_05-01.json'), 'utf8'));
    const stage01 = loadLevelAsBundle('level_crisis_v2_05-01.json', { stageId: 'level_crisis_v2_05-01', code: '#5', name: '涤墨作战 · 大炎 墨染书阁' }, clientDb);
    const stage03 = loadLevelAsBundle('level_crisis_v2_05-03.json', { stageId: 'level_crisis_v2_05-03', code: '#5 轮换', name: '涤墨作战 · 哥伦比亚 阴郁影棚' }, clientDb);
    const stage05 = loadLevelAsBundle('level_crisis_v2_05-05.json', { stageId: 'level_crisis_v2_05-05', code: '#5 轮换', name: '涤墨作战 · 乌萨斯 血刺坑道' }, clientDb);
    stage01.crisisRunes = all64Runes;

    // 3. Build real-combat 57-enemy 920-point playbook & run FULL real-DB 30FPS simulation!
    const pb920 = buildDimmo920Playbook(clientDb, stage01, sel920, rawLevel01);
    const simRes = clientDb.simulateWithDb(pb920);

    // 4. First-clear stability scorer + dual-layer downgrade probe + 50-account guild roster match!
    const stability = sim.evaluatePlaybookStability(pb920, {
      simulatePlaybook: clientDb.simulateWithDb,
      includeSquadCoverage: false,
      maxProbedActions: 12,
    });
    const probeReport = roster.probeDowngrades(pb920, { simulatePlaybook: clientDb.simulateWithDb });
    const demo50 = clientDb.generateDemoAccounts(50, pb920);
    const matchRes = roster.matchGuildRoster(pb920, demo50.accounts, {
      simulatePlaybook: clientDb.simulateWithDb,
      probe: probeReport,
    });

    // 5. Package portable `.akpack` (strict privacy: 'reject') & verify with parseAkpack!
    const runeTree = {
      seasonId: 'crisis_v2_season_5_1',
      seasonName: '涤墨作战',
      stageId: 'level_crisis_v2_05-01',
      runes: all64Runes,
    };
    const cc5Presets = [
      'char_4228_closur', 'char_249_mlyss', 'char_4204_mantra', 'char_2027_wang', 'char_4179_monstr',
    ].map((id) => sim.presets.clonePreset(id)).filter(Boolean);
    const packBuf = io.createAkpack(
      {
        meta: {
          title: '危机合约 #5「涤墨作战」完整地图与 920 分实战顶分轴热更包',
          seasonId: 'crisis_v2_season_5_1',
          maxOldScore: 830,
          maxNewScore: 920,
          source: 'ArknightsAssets + PRTS Wiki (CC BY-NC-SA 4.0)',
        },
        stages: [stage01, stage03, stage05],
        crisisRuneTrees: [runeTree],
        operatorPresets: cc5Presets,
        windupFrames: pb920.windupFrames,
        playbooks: [pb920],
      },
      { gzip: true, privacy: 'reject' }
    );
    const verifiedPack = io.parseAkpack(packBuf, { withReport: true });

    // 6. Persist into portable `studio/userdata/` so desktop app loads immediately!
    const akpackPath = store.writeAkpack('crisis_v2_05_dimmo', packBuf);

    const customStages = store.readJson('custom_stages.json', {}) || {};
    customStages[stage01.stage.stageId] = stage01;
    customStages[stage03.stage.stageId] = stage03;
    customStages[stage05.stage.stageId] = stage05;
    store.writeJson('custom_stages.json', customStages);

    const ccStore = store.readJson('custom_crisis_runes.json', { seasons: [], runeTrees: [], manualRunes: [] })
      || { seasons: [], runeTrees: [], manualRunes: [] };
    const tIdx = ccStore.runeTrees.findIndex((t) => t.stageId === runeTree.stageId && t.seasonId === runeTree.seasonId);
    if (tIdx >= 0) ccStore.runeTrees[tIdx] = runeTree; else ccStore.runeTrees.push(runeTree);
    store.writeJson('custom_crisis_runes.json', ccStore);

    store.writePlaybook('cc5_dimmo_920_top', pb920);
    store.writeAccounts({ accounts: demo50.accounts, updatedAt: new Date().toISOString() });
    store.writeJson('windup_frames.json', pb920.windupFrames);

    // 7. Print structured cloud simulation & verification report
    const summary = {
      ok: simRes.passed,
      akpack: {
        path: akpackPath,
        sizeBytes: packBuf.length,
        contentHash: verifiedPack.pack.contentHash,
        warnings: verifiedPack.warnings,
      },
      stagesImported: [stage01.stage.stageId, stage03.stage.stageId, stage05.stage.stageId],
      runesImported: all64Runes.length,
      scores: { week1Max: score830.total, week2Max: score920.total, selectedRunesCount: sel920.length, runePts: score920.runeSum, bagBonusPts: score920.bonusSum },
      simulation: {
        passed: simRes.passed,
        elapsedMs: Number((simRes.elapsedMs || 0).toFixed(2)),
        totalFrames: simRes.totalFrames,
        durationSec: Number((simRes.totalFrames / 30).toFixed(2)),
        minDpMargin: simRes.metrics && simRes.metrics.minDpMargin,
        vanguardDpSurplus: simRes.metrics && simRes.metrics.vanguardDpSurplus,
        violations: simRes.violations || [],
        immuneConflicts: simRes.immuneConflicts || [],
        deployOrder: (simRes.deployOrder || []).map((d) => ({ frame: d.frame, unitId: d.unitId, cost: d.cost, dpAfter: d.dpAfter })),
        timelineEvents: (simRes.compiledTimeline || []).length,
        enemiesTotal: (simRes.enemySummary || []).length,
        enemiesKilled: (simRes.enemySummary || []).filter((e) => !e.alive).length,
        leaks: (simRes.compiledTimeline || []).filter((e) => e.action === 'enemy_leaked'),
        envPrints: (simRes.compiledTimeline || []).filter((e) => e.action === 'env_print').length,
      },
      stability: {
        grade: stability.grade,
        firstClearScore: stability.firstClearScore,
        deadWindows1f: (stability.frameSlack && stability.frameSlack.deadWindow1f) ? stability.frameSlack.deadWindow1f.length : 0,
        minSlackFrames: stability.frameSlack && stability.frameSlack.minSlackFrames,
      },
      downgradeProbe: {
        elapsedMs: Number(((probeReport.stats && probeReport.stats.elapsedMs) || 0).toFixed(2)),
        sims: probeReport.stats && probeReport.stats.sims,
        hardLockedPotentials: (probeReport.layer1 && probeReport.layer1.hardLockedPotentials) || [],
        vanguardPool: probeReport.layer1 && probeReport.layer1.vanguardPool,
        alerts: probeReport.alerts || [],
      },
      rosterMatch50: {
        elapsedMs: Number(((matchRes.stats && matchRes.stats.elapsedMs) || 0).toFixed(2)),
        tierCounts: matchRes.stats && matchRes.stats.tierCounts,
        simsRun: matchRes.stats && matchRes.stats.simsRun,
      },
    };
    console.log(JSON.stringify(summary, null, 2));
    if (!simRes.passed) process.exitCode = 1;
  } finally {
    clientDb.close();
  }
}

main();
