/* Mujica CC Studio — v3 Visual-First Unified Tactical Cockpit Renderer
 * - Unified Workspace 1 (作战台): Top BIG 3D-feeling Tactical Map + Bottom Compact Icon-First
 *   60fps Timeline ALWAYS synced by one live Playhead + Left Slim Avatar/Skill Squad Dock +
 *   Right Short-Badge Crisis Rune Strip & On-Demand Inspector.
 * - Direct Visual Authoring: Drag operator portraits from Squad Dock onto map tiles; click
 *   deployed operators on map for 1-click Floating Action Popover; drag action pills directly
 *   along the timeline!
 * - Offline Icon URLs (`mujica-asset://avatars/`, `skills/`, `enemies/`), 0 external CDNs,
 *   0 inline handlers, 100% of window.mujicaStudio IPC hooks preserved. */
(function () {
  'use strict';

  const FPS = 30;
  const api = window.mujicaStudio || null;

  // ==================== Lookups & Helpers ====================
  const PROF_ZH = {
    PIONEER: '先锋', WARRIOR: '近卫', TANK: '重装', SNIPER: '狙击',
    CASTER: '术师', MEDIC: '医疗', SUPPORT: '辅助', SPECIAL: '特种', TOKEN: '召唤',
  };
  const PROF_COLORS = {
    PIONEER: '#38bdf8', WARRIOR: '#f97316', TANK: '#60a5fa', SNIPER: '#f43f5e',
    CASTER: '#a78bfa', MEDIC: '#34d399', SUPPORT: '#eab308', SPECIAL: '#22d3ee',
  };
  const ROLE_ZH = {
    tool: '工具人', vanguard: '先锋', support: '辅助/拐', sub_dps: '副C', main_dps: '主C',
  };
  const IMMUNITY_ZH = {
    teleport: '免疫传送', teleportImmune: '免疫传送',
    sleep: '免疫沉睡', sleepImmune: '免疫沉睡',
    attract: '免疫诱导', attractImmune: '免疫诱导',
    frozen: '免疫冻结', frozenImmune: '免疫冻结',
    stun: '免疫晕眩', stunImmune: '免疫晕眩',
    groundBound: '免疫束缚', root: '免疫束缚',
    sluggish: '免疫停顿', sluggishImmune: '免疫停顿',
    feared: '免疫战栗', tremble: '免疫战栗',
    palsy: '免疫麻痹', palsyImmune: '免疫麻痹',
    levitate: '免疫浮空', levitateImmune: '免疫浮空',
    silence: '免疫沉默', silenceImmune: '免疫沉默',
  };
  const IMMUNITY_SHORT = {
    teleport: '免传', teleportImmune: '免传',
    sleep: '免睡', sleepImmune: '免睡',
    attract: '免拉', attractImmune: '免拉',
    frozen: '免冻', frozenImmune: '免冻',
    stun: '免晕', stunImmune: '免晕',
    groundBound: '免缚', root: '免缚',
    sluggish: '免停', sluggishImmune: '免停',
    feared: '免惧', tremble: '免惧',
    palsy: '免麻', palsyImmune: '免麻',
    levitate: '免浮', levitateImmune: '免浮',
    silence: '免默', silenceImmune: '免默',
  };
  const INTENT_ZH = {
    ASAP_ON_DP: '费够即下',
    READY_ON_SP: '好技即开',
    READY_ON_CHARGE_K: '满K层即开',
    INTERCEPT_AT_TILE: '到格拦截',
    CHAIN_AFTER_SPAN: '无缝接力',
    RETREAT_AFTER_SKILL: '技完即撤',
    RETREAT_AFTER_N_HITS: 'N刀即撤',
    FIXED_FRAME: '固定帧',
  };
  const ACTION_ZH = {
    deploy: '部署', skill: '开技能', retreat: '撤退', cancel_skill: '关技能',
  };
  const ENEMY_LV_ZH = { BOSS: '领袖', ELITE: '精英', NORMAL: '普通' };
  const TILE_BUILD_ZH = { MELEE: '地面', RANGED: '高台', ALL: '通用', NONE: '不可部署' };
  const UPGRADE_FIELD_ZH = { skillLevel: '专精', moduleLevel: '模组', level: '等级', elite: '精英', potential: '潜能', trust: '信赖' };
  const BLACKBOARD_KEY_ZH = {
    atk: '攻击力',
    atk_scale: '攻击倍率',
    min_atk_scale: '最低攻击倍率',
    max_atk_scale: '最高攻击倍率',
    append_atk_scale: '追加攻击倍率',
    def: '防御力',
    max_hp: '最大生命',
    hp_ratio: '生命比例',
    magic_resistance: '法术抗性',
    attack_speed: '攻速',
    base_attack_time: '攻击间隔',
    cost: '部署费用',
    block_cnt: '阻挡数',
    respawn_time: '再部署时间',
    range_radius: '作用半径',
    max_target: '目标上限',
    'attack@max_target': '同时攻击数',
    'attack@sleep': '攻击沉睡(秒)',
    'attack@prob': '触发概率',
    'attack@atk_scale': '攻击倍率',
    'attack@atk_scale_s1': '1技攻击倍率',
    'attack@atk_scale_s2': '2技攻击倍率',
    'attack@atk_scale_s3': '3技攻击倍率',
    'attack@atk_scale_3': '3技攻击倍率',
    'attack@max_target_s2': '2技目标数',
    sleep: '沉睡(秒)',
    stun: '晕眩(秒)',
    stun_duration: '晕眩(秒)',
    sluggish: '停顿(秒)',
    unmove: '束缚(秒)',
    frozen: '冻结(秒)',
    silence: '沉默(秒)',
    ep_damage_ratio: '元素损伤比',
    ep_damage_scale: '元素损伤倍率',
    ep_damage_ratio_token: '召唤物损伤比',
    heal_scale: '治疗倍率',
    talent_scale: '天赋倍率',
    max_distance: '最远距离',
    taunt_level: '嘲讽等级',
    times: '连击次数',
    cnt: '生效次数',
    max_cnt: '弹药/次数',
    ct: '充能次数',
    buff_time: '持续时间(秒)',
    interval_damage: '间隔伤害倍率',
    projectile_range: '弹道范围',
    'attack@projectile_range': '攻击·弹道范围',
    trigger_time: '触发间隔(秒)',
    value: '数值',
    ratio: '比例',
    e_atk: '额外攻击',
    e_attack_speed: '额外攻速',
    prob: '触发概率',
    duration: '持续时间',
    interval: '触发间隔',
    sp: '技力',
    cost_return: '返还费用',
    move_speed: '移速',
    mass_level: '重量',
    damage_scale: '伤害倍率',
    damage_resistance: '减伤比例',
    scale: '倍率',
  };
  function translateBbKey(rawKey) {
    const k = String(rawKey || '').trim();
    if (!k) return '参数';
    if (BLACKBOARD_KEY_ZH[k]) return BLACKBOARD_KEY_ZH[k];
    const atIdx = k.indexOf('@');
    if (atIdx > 0) {
      const pfx = k.slice(0, atIdx);
      const rest = k.slice(atIdx + 1);
      const pfxZh = pfx === 'attack' ? '攻击·' : (pfx === 'talent' ? '天赋·' : (pfx === 'skill' ? '技能·' : ''));
      if (BLACKBOARD_KEY_ZH[rest]) return `${pfxZh}${BLACKBOARD_KEY_ZH[rest]}`;
    }
    return k;
  }
  function formatSeasonNameZh(name, id) {
    const raw = String(name || id || '');
    const m = /^recalRune\s*#?(\d+)/i.exec(raw);
    if (m) return `复刻合约 #${m[1]}`;
    return raw;
  }
  function translateRuneKeyZh(key) {
    const k = String(key || '');
    if (k.includes('forbid_location')) return '禁格词条';
    if (k.includes('costrecovery') || k.includes('cost_recovery')) return '回费词条';
    if (k.includes('cost')) return '费用词条';
    if (k.includes('squadnum') || k.includes('pcharnum') || k.includes('lifepoint')) return '编队/部署词条';
    if (k.includes('respawn')) return '再部署词条';
    if (k.includes('attackradius')) return '敌方射程词条';
    if (k.includes('enemy_attribute') || k.includes('enemy_')) return '敌方强化词条';
    if (k.includes('char_attribute') || k.includes('char_')) return '我方削弱词条';
    if (k.includes('env_') || k.includes('level_')) return '环境机制词条';
    return '合约词条';
  }

  const RUNE_CAT_SVGS = {
    hp: '<svg class="rune-ico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21s-7-4.35-9.2-8.2C1.2 9.9 2.6 6 6.3 5.3c2-.4 3.9.6 5.7 2.5 1.8-1.9 3.7-2.9 5.7-2.5 3.7.7 5.1 4.6 3.5 7.5C19 16.65 12 21 12 21z"/></svg>',
    atk: '<svg class="rune-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 17.5L3 6V3h3l11.5 11.5"/><path d="M13 19l6-6"/><path d="M16 16l4 4"/></svg>',
    def: '<svg class="rune-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 5-3.2 8.2-7 9-3.8-.8-7-4-7-9V6l7-3z"/></svg>',
    dp: '<svg class="rune-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 8v8M9.5 10.5h5M9.5 13.5h5"/></svg>',
    ban: '<svg class="rune-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="6.5" y1="6.5" x2="17.5" y2="17.5"/></svg>',
    squad: '<svg class="rune-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="8" r="3"/><path d="M3 19c0-2.8 2.6-4.5 6-4.5s6 1.7 6 4.5"/><path d="M17 10v6M14 13h6"/></svg>',
    env: '<svg class="rune-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    enemy: '<svg class="rune-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c4.5 0 8 3 8 7.5 0 2.5-1.2 4.4-3 5.6V19H7v-2.9C5.2 14.9 4 13 4 10.5 4 6 7.5 3 12 3z"/><circle cx="9" cy="10.5" r="1.2" fill="currentColor"/><circle cx="15" cy="10.5" r="1.2" fill="currentColor"/></svg>',
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function stripAkMarkup(s) {
    return String(s == null ? '' : s)
      .replace(/<[@$][^>]+>/g, '')
      .replace(/<\/>/g, '')
      .replace(/\\n/g, ' ');
  }
  function pad2(n) { return String(Math.floor(Math.max(0, n))).padStart(2, '0'); }
  function fmtClock(frame) {
    const f = Math.max(0, Math.round(Number(frame) || 0));
    const sec = Math.floor(f / FPS);
    return `${pad2(Math.floor(sec / 60))}:${pad2(sec % 60)}.${pad2(f % FPS)}`;
  }
  function fmtSkillLv(lv) {
    const n = Number(lv || 10);
    return n > 7 ? `专${n - 7}` : `${n}级`;
  }
  function fmtCompactHp(hp) {
    const n = Math.round(Number(hp || 0));
    if (n >= 100000) return `${Math.round(n / 1000)}k`;
    if (n >= 10000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
    return String(n);
  }
  function num(v, fb) { const n = Number(v); return Number.isFinite(n) ? n : fb; }
  function deepClone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function safeJson(s, fb) { try { return JSON.parse(s); } catch (_) { return fb; } }

  // Safe offline icon URL helpers (compatible before & after preload.cjs adds getters!)
  function appendIconVer(url) {
    const v = (window.MujicaIcons && typeof window.MujicaIcons.getCacheVersion === 'function') ? window.MujicaIcons.getCacheVersion() : 0;
    if (!url || !v) return url;
    return `${url}${url.includes('?') ? '&' : '?'}v=${v}`;
  }
  function avatarUrl(charId) {
    if (!charId) return '';
    const base = (api && typeof api.getAvatarUrl === 'function')
      ? api.getAvatarUrl(charId)
      : `mujica-asset://avatars/${encodeURIComponent(String(charId))}.webp`;
    return appendIconVer(base);
  }
  function skillIconUrl(skillId) {
    if (!skillId) return '';
    const base = (api && typeof api.getSkillIconUrl === 'function')
      ? api.getSkillIconUrl(skillId)
      : `mujica-asset://skills/${encodeURIComponent(String(skillId))}.webp`;
    return appendIconVer(base);
  }
  function enemyIconUrl(enemyId) {
    if (!enemyId) return '';
    const base = (api && typeof api.getEnemyIconUrl === 'function')
      ? api.getEnemyIconUrl(enemyId)
      : `mujica-asset://enemies/${encodeURIComponent(String(enemyId))}.webp`;
    return appendIconVer(base);
  }

  function filterValidModules(modules) {
    const out = [];
    for (const m of (modules || [])) {
      if (!m) continue;
      if (m.isContractValid === false || m.is_contract_valid === 0) continue;
      const tn = String(m.typeName || m.type_name || m.typeIcon || '').trim();
      const up = tn.toUpperCase();
      if (!tn || up === 'ORIGINAL' || up.startsWith('ISW-') || up.startsWith('RA-') || up.startsWith('SO-')) continue;
      const bm = /-([A-Za-zΔ]+)$/.exec(tn);
      let branch = m.branch || m.moduleBranch || m.module_branch || (bm ? bm[1].toUpperCase() : '');
      if (branch === 'D') branch = 'Δ';
      out.push({
        equipId: m.equipId || m.equip_id || m.uniEquipId || tn,
        typeName: tn,
        branch: branch || tn,
        nameZh: m.nameZh || m.name_zh || tn,
      });
    }
    return out;
  }

  function normalizeList(res, key) {
    if (Array.isArray(res)) return res;
    if (res && Array.isArray(res[key])) return res[key];
    return [];
  }

  function toast(msg, kind) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.className = `toast show ${kind || ''}`;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.className = 'toast'; }, 2400);
  }

  // ==================== Global State ====================
  const S = {
    activeTab: 'cockpit',       // 'cockpit' | 'roster' | 'runtime'
    rightPaneOpen: true,        // Right pane open by default on cockpit
    activeRightTab: 'runes',    // 'runes' | 'inspector'
    activeSubtab: 'operator',   // 'operator' | 'action' | 'diag'
    activeRtTray: 'export',
    probeDetailsOpen: false,

    // Unified Playhead & Playback Engine (synced 1:1 between Top Map & Bottom Timeline!)
    playheadFrame: 540,
    isPlaying: false,
    _playRaf: null,
    _playLastTs: 0,

    appInfo: null,
    stages: [],
    stageBundle: null,
    crisisSeasons: [],
    activeSeasonId: null,
    activeRuneIds: new Set(),
    manualRunes: [],
    operatorsList: [],
    operatorSummaryMap: new Map(),
    operatorBundles: new Map(),
    resolvedStats: new Map(),
    presets: [],
    playbooksList: [],
    playbook: null,
    simResult: null,
    stabilityReport: null,
    undoStack: [],
    redoStack: [],
    simSeq: 0,
    selectedUnitId: null,
    selectedActionId: null,

    // Map & Popover state
    mapSelectedTile: null,
    mapDirection: 'RIGHT',
    mapRangeOpId: null,
    mapRangeGrids: [],
    mapRouteMode: 'clean',
    mapRouteFilter: 0,
    popoverUnitId: null,
    draggingOp: null, // { unitId, charId, position }

    // Roster tab state
    probeReport: null,
    accounts: [],
    matchResult: null,
    activeTierFilter: 'ALL',

    // Runtime tab state
    runtimeStatus: null,
    windupRecords: [],
    lastSandboxToken: null,

    // Canvas instances
    timelineCanvas: null,
    tacticalMap: null,
  };

  // ==================== Operator & Icon Metadata Helpers ====================
  function playbookOps() {
    if (!S.playbook) return [];
    if (!Array.isArray(S.playbook.operators)) S.playbook.operators = [];
    return S.playbook.operators;
  }

  function getOpMeta(charIdOrUnitId) {
    const key = String(charIdOrUnitId || '');
    const ops = playbookOps();
    const inSquad = ops.find((o) => o.unitId === key || o.charId === key);
    const charId = (inSquad && (inSquad.charId || inSquad.presetId)) || key;
    const bundle = S.operatorBundles.get(charId);
    const summary = S.operatorSummaryMap.get(charId);
    const st = (inSquad && S.resolvedStats.get(inSquad.unitId)) || (inSquad && inSquad.stats) || {};
    const nameZh = (inSquad && inSquad.nameZh)
      || st.nameZh
      || (bundle && bundle.operator && (bundle.operator.nameZh || bundle.operator.name_zh))
      || (summary && summary.nameZh)
      || key
      || '—';
    const profession = String(
      (inSquad && inSquad.profession)
      || st.profession
      || (bundle && bundle.operator && bundle.operator.profession)
      || (summary && summary.profession)
      || ''
    ).toUpperCase();
    const position = String(
      st.position
      || (bundle && bundle.operator && bundle.operator.position)
      || (summary && summary.position)
      || (['SNIPER', 'CASTER', 'MEDIC', 'SUPPORT'].includes(profession) ? 'RANGED' : 'MELEE')
    ).toUpperCase();
    const rarity = Number(
      (inSquad && inSquad.rarity)
      || st.rarity
      || (bundle && bundle.operator && bundle.operator.rarity)
      || (summary && summary.rarity)
      || 6
    );
    const skillIndex = (inSquad && ((inSquad.build && inSquad.build.skillIndex) || inSquad.skillIndex)) || 1;
    let skillId = st.skillId || (inSquad && inSquad.skill && inSquad.skill.skillId) || '';
    if (!skillId && bundle && Array.isArray(bundle.skills)) {
      const sk = bundle.skills.find((s) => Number(s.skillIndex || s.skill_index) === Number(skillIndex))
        || bundle.skills[skillIndex - 1];
      if (sk) skillId = sk.skillId || sk.skill_id || '';
    }
    return { charId, nameZh, profession, position, rarity, skillIndex, skillId };
  }

  function opDisplayName(charIdOrUnitId) {
    return getOpMeta(charIdOrUnitId).nameZh;
  }

  function buildSkillIdMap() {
    const map = new Map();
    for (const op of playbookOps()) {
      const meta = getOpMeta(op.unitId);
      if (meta.skillId) map.set(op.unitId, meta.skillId);
    }
    return map;
  }

  function renderAvatarHtml(charIdOrUnitId, opts) {
    const o = opts || {};
    const size = o.size || 42;
    const meta = getOpMeta(charIdOrUnitId);
    const cid = o.charId || meta.charId;
    const name = o.nameZh || meta.nameZh;
    const prof = String(o.profession || meta.profession || '').toUpperCase();
    const rarity = Math.max(1, Math.min(6, Number(o.rarity || meta.rarity || 6)));
    const profCol = PROF_COLORS[prof] || '#38bdf8';
    const monogram = String(name || cid || '?').replace(/^char_\d+_/, '').slice(0, size >= 32 ? 2 : 1);
    const url = avatarUrl(cid);
    const showRarity = o.showRarity !== false;

    return `
      <div class="op-avatar op-avatar-${size} r${rarity}" style="--prof-col:${profCol}">
        <div class="op-avatar-fb">${esc(monogram)}</div>
        ${url ? `<img class="op-avatar-img" src="${esc(url)}" alt="${esc(name)}" decoding="async" />` : ''}
        ${showRarity ? '<span class="op-avatar-rarity"></span>' : ''}
      </div>
    `;
  }

  function renderSkillIconHtml(skillId, opts) {
    const o = opts || {};
    const size = o.size || 20;
    const sIdx = o.skillIndex || 1;
    const url = skillIconUrl(skillId);
    const extraCls = o.overlap ? ' skill-icon-overlap' : '';
    const dataAttr = o.dataCap ? ` data-cap="${esc(o.dataCap)}"` : '';
    const titleAttr = o.title ? ` title="${esc(o.title)}"` : '';
    return `
      <div class="skill-icon skill-icon-${size}${extraCls}"${dataAttr}${titleAttr}>
        <div class="skill-icon-fb">${esc(sIdx)}技</div>
        ${url ? `<img class="skill-icon-img" src="${esc(url)}" alt="${esc(sIdx)}技" decoding="async" />` : ''}
      </div>
    `;
  }

  function renderAvatarWithSkillHtml(charIdOrUnitId, opts) {
    const o = opts || {};
    const meta = getOpMeta(charIdOrUnitId);
    const avatarSize = o.size || 42;
    const skillSize = o.skillSize || (avatarSize >= 40 ? 20 : 16);
    const sId = o.skillId !== undefined ? o.skillId : meta.skillId;
    const sIdx = o.skillIndex != null ? o.skillIndex : meta.skillIndex;
    return `
      <div class="op-avatar-stack">
        ${renderAvatarHtml(charIdOrUnitId, Object.assign({}, o, { size: avatarSize }))}
        ${renderSkillIconHtml(sId, { size: skillSize, skillIndex: sIdx, overlap: true, dataCap: o.skillClickable ? 'skillIndex' : '', title: o.skillClickable ? `${sIdx}技能 · 点击切换` : `${sIdx}技能` })}
      </div>
    `;
  }

  function renderEnemyIconHtml(enemyId, opts) {
    const o = opts || {};
    const size = o.size || 36;
    const lv = String(o.level || 'NORMAL').toUpperCase();
    const name = o.name || enemyId || '?';
    const ch = String(name).replace(/^萨卡兹/, '').slice(0, 1);
    const url = enemyIconUrl(enemyId);
    return `
      <div class="enemy-icon enemy-icon-${size} ${esc(lv)}">
        <div class="enemy-icon-fb">${esc(ch)}</div>
        ${url ? `<img class="enemy-icon-img" src="${esc(url)}" alt="${esc(name)}" decoding="async" />` : ''}
      </div>
    `;
  }

  function hydrateIconImages(root) {
    const scope = root || document;
    scope.querySelectorAll('img.op-avatar-img, img.skill-icon-img, img.enemy-icon-img').forEach((img) => {
      if (img.complete) {
        if (img.naturalWidth > 0) img.classList.add('is-loaded');
        else img.classList.add('is-broken');
      }
    });
  }

  function bindGlobalIconImageHandlers() {
    const isIconImg = (t) => t && t.tagName === 'IMG' && t.classList && (
      t.classList.contains('op-avatar-img')
      || t.classList.contains('skill-icon-img')
      || t.classList.contains('enemy-icon-img')
    );
    document.addEventListener('load', (e) => {
      if (isIconImg(e.target)) {
        e.target.classList.add('is-loaded');
        e.target.classList.remove('is-broken');
      }
    }, true);
    document.addEventListener('error', (e) => {
      if (isIconImg(e.target)) e.target.classList.add('is-broken');
    }, true);
  }

  // ==================== Floating Rich Tooltip (Runes & Stage Enemies) ====================
  function showFloatingTooltip(anchorEl, html) {
    const tip = $('floating-tooltip');
    if (!tip || !anchorEl) return;
    tip.innerHTML = html;
    tip.classList.remove('hidden');
    const r = anchorEl.getBoundingClientRect();
    const tw = tip.offsetWidth || 250;
    const th = tip.offsetHeight || 80;
    let left = r.left - tw - 10;
    if (left < 10) left = Math.min(window.innerWidth - tw - 10, r.right + 10);
    let top = Math.max(10, Math.min(window.innerHeight - th - 28, r.top));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function hideFloatingTooltip() {
    const tip = $('floating-tooltip');
    if (tip) tip.classList.add('hidden');
  }

  // ==================== Crisis Rune Compressor (Crisp 4-6 Char Numeric Badges) ====================
  function compressRuneToBadge(rune) {
    if (rune && rune.raw && rune.raw.shortLabel) {
      return { cat: rune.raw.badgeCat || 'enemy', label: rune.raw.shortLabel };
    }
    const desc = String(rune.description || '').replace(/％/g, '%');
    const key = String(rune.key || '');
    const mutex = String(rune.mutexGroupKey || '');

    // 1) Forbidden tiles (global_forbid_location)
    const forbidM = /地图中的(\d+)个(高台|地面)位置无法部署/.exec(desc);
    if (forbidM) return { cat: 'ban', label: `禁${forbidM[1]}${forbidM[2]}` };
    if (key.includes('forbid_location')) return { cat: 'ban', label: '禁部署格' };

    // 2) Deploy limit
    const limitM = /同时部署人数降至(\d+)/.exec(desc);
    if (limitM) return { cat: 'squad', label: `部署限${limitM[1]}` };

    // 3) DP recovery reduction
    const dpSlowM = /自然回复速度降低(\d+)%/.exec(desc);
    if (dpSlowM) return { cat: 'dp', label: `回费-${dpSlowM[1]}%` };
    if (desc.includes('部署费用+') && desc.includes('再部署时间+')) {
      const cM = /部署费用\+(\d+)/.exec(desc);
      return { cat: 'dp', label: cM ? `费+${cM[1]}/再` : '加费延再' };
    }
    const costAddM = /部署费用\+(\d+)/.exec(desc);
    if (costAddM) return { cat: 'dp', label: `部署+${costAddM[1]}费` };

    // 4) Ally ATK / HP / DEF reductions
    const allyAtkM = /所有我方单位的?攻击力([+-]\d+%)/.exec(desc);
    if (allyAtkM) return { cat: 'atk', label: `我攻${allyAtkM[1]}` };
    const allyHpM = /所有我方单位的?生命值([+-]\d+%)/.exec(desc);
    if (allyHpM) return { cat: 'hp', label: `我血${allyHpM[1]}` };
    const allyDefM = /所有我方单位的?防御力([+-]\d+%)/.exec(desc);
    if (allyDefM) return { cat: 'def', label: `我防${allyDefM[1]}` };

    // 5) Enemy global HP / ATK / DEF / Damage Reduction
    const physDownM = /受到的物理伤害([+-]\d+%)/.exec(desc);
    if (physDownM) return { cat: 'def', label: `物伤${physDownM[1]}` };
    const artsDownM = /受到的法术伤害([+-]\d+%)/.exec(desc);
    if (artsDownM) return { cat: 'def', label: `法伤${artsDownM[1]}` };

    const enemyHpAtkM = /所有敌人生命值\+(\d+)%.*攻击力\+(\d+)%/.exec(desc);
    if (enemyHpAtkM) return { cat: 'hp', label: `血+${enemyHpAtkM[1]}/攻` };
    const enemyHpM = /所有敌人的?生命值([+-]\d+%)/.exec(desc);
    if (enemyHpM) return { cat: 'hp', label: `敌血${enemyHpM[1]}` };
    const enemyHpToM = /所有敌人的?生命值提升至(\d+%)/.exec(desc);
    if (enemyHpToM) return { cat: 'hp', label: `敌血${enemyHpToM[1]}` };
    const enemyAtkToM = /所有敌人的?攻击力提升至(\d+%)/.exec(desc);
    if (enemyAtkToM) return { cat: 'atk', label: `敌攻${enemyAtkToM[1]}` };
    const enemyAtkM = /所有敌人的?攻击力([+-]\d+%)/.exec(desc);
    if (enemyAtkM) return { cat: 'atk', label: `敌攻${enemyAtkM[1]}` };
    const enemyDefM = /所有敌人的?防御力([+-]\d+%?)/.exec(desc);
    if (enemyDefM) return { cat: 'def', label: `敌防${enemyDefM[1]}` };
    const enemySpdM = /移动速度([+-]\d+%)/.exec(desc);

    // 6) Named Crisis Enemy / Environment Special Runes
    if (mutex.includes('pollut') || desc.includes('凋亡损伤')) {
      const dm = /提高至(\d+%)/.exec(desc);
      return { cat: 'env', label: dm ? `污染${dm[1]}` : '污染凋亡' };
    }
    if (mutex.includes('kodoeat')) {
      const hm = /生命值(\+\d+%)/.exec(desc);
      return { cat: 'enemy', label: hm ? `吸纳${hm[1]}` : '吸纳强化' };
    }
    if (mutex.includes('lock') || desc.includes('攻击范围扩大至原来2倍')) {
      return { cat: 'enemy', label: '术师×2射程' };
    }
    if (mutex.includes('skyland')) {
      if (desc.includes('攻击额外提升')) return { cat: 'enemy', label: '哨兵狂化' };
      const hm = /生命值\+(\d+%)/.exec(desc);
      if (hm) return { cat: 'enemy', label: `哨兵+${hm[1]}` };
      return { cat: 'enemy', label: '枯枝哨兵' };
    }

    // 7) General numeric fallback
    if (desc.includes('生命值')) {
      const m = /生命值([+-]?\d+%)/.exec(desc);
      return { cat: 'hp', label: m ? `生命${m[1]}` : '生命强化' };
    }
    if (desc.includes('攻击力')) {
      const m = /攻击力(?:提升至)?([+-]?\d+%)/.exec(desc);
      return { cat: 'atk', label: m ? `攻击${m[1]}` : '攻击强化' };
    }
    if (enemySpdM) return { cat: 'enemy', label: `移速${enemySpdM[1]}` };
    if (key.includes('cost')) return { cat: 'dp', label: '费用词条' };
    if (key.includes('char_')) return { cat: 'squad', label: '我方削弱' };
    if (key.includes('env_')) return { cat: 'env', label: '环境词条' };

    const clean = desc.replace(/\[手工\]\s*/g, '').replace(/[，。；、\s]+/g, '').slice(0, 6);
    return { cat: 'enemy', label: clean || key.slice(0, 6) };
  }

  // ==================== Fallback Standalone Demo State ====================
  function makeOfflineDemoState() {
    const demoPlaybook = {
      id: 'demo-offline',
      name: '#5-799-C · 酒神缇缇永控示例轴',
      stage: {
        stageId: 'level_recalrune_02-04',
        options: { initialCost: 18, maxCost: 99, costIncreaseTime: 0.5, moveMultiplier: 0.5 },
        runes: [],
        forbiddenTiles: [],
      },
      operators: [
        { unitId: 'char_151_myrtle', charId: 'char_151_myrtle', nameZh: '桃金娘', profession: 'PIONEER', rarity: 4, tile: [4, 6], direction: 'RIGHT', build: { elite: 2, level: 70, potential: 6, trust: 100, skillIndex: 1, skillLevel: 10, moduleId: null, moduleLevel: 0 }, stats: { cost: 8, skillId: 'skchr_myrtle_1', position: 'MELEE' } },
        { unitId: 'char_222_bpipe', charId: 'char_222_bpipe', nameZh: '风笛', profession: 'PIONEER', rarity: 6, tile: [6, 6], direction: 'LEFT', build: { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 3, skillLevel: 10, moduleId: null, moduleLevel: 0 }, stats: { cost: 11, skillId: 'skchr_bpipe_3', position: 'MELEE' } },
        { unitId: 'char_2025_shu', charId: 'char_2025_shu', nameZh: '黍', profession: 'TANK', rarity: 6, tile: [6, 4], direction: 'LEFT', build: { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 3, skillLevel: 10, moduleId: null, moduleLevel: 0 }, stats: { cost: 20, skillId: 'skchr_shu_3', position: 'MELEE' } },
        { unitId: 'char_4056_titi', charId: 'char_4056_titi', nameZh: '缇缇', profession: 'MEDIC', rarity: 6, tile: [6, 5], direction: 'LEFT', build: { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 3, skillLevel: 10, moduleId: null, moduleLevel: 0 }, stats: { cost: 15, skillId: 'skchr_titi_3', position: 'RANGED' } },
        { unitId: 'char_1042_phatm2', charId: 'char_1042_phatm2', nameZh: '酒神', profession: 'SUPPORT', rarity: 6, tile: [5, 5], direction: 'DOWN', build: { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 2, skillLevel: 10, moduleId: null, moduleLevel: 0 }, stats: { cost: 14, skillId: 'skchr_phatm2_2', position: 'RANGED' } },
        { unitId: 'char_2026_yu', charId: 'char_2026_yu', nameZh: '余', profession: 'TANK', rarity: 6, tile: [7, 4], direction: 'LEFT', build: { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 2, skillLevel: 10, moduleId: null, moduleLevel: 0 }, stats: { cost: 24, skillId: 'skchr_yu_2', position: 'MELEE' } },
      ],
      enemies: [],
      actions: [
        { id: 'A1', unitId: 'char_151_myrtle', action: 'deploy', intent: { kind: 'ASAP_ON_DP' }, autoPause: false },
        { id: 'A2', unitId: 'char_151_myrtle', action: 'skill', intent: { kind: 'READY_ON_SP' }, autoPause: false },
        { id: 'A3', unitId: 'char_2025_shu', action: 'deploy', intent: { kind: 'ASAP_ON_DP' }, autoPause: false },
        { id: 'A4', unitId: 'char_4056_titi', action: 'deploy', intent: { kind: 'ASAP_ON_DP' }, autoPause: true },
        { id: 'A5', unitId: 'char_4056_titi', action: 'skill', intent: { kind: 'READY_ON_SP' }, autoPause: true },
        { id: 'A6', unitId: 'char_2025_shu', action: 'skill', intent: { kind: 'READY_ON_SP' }, autoPause: true },
      ],
      objectives: { kills: [], controlWindows: [] },
    };
    const demoSim = {
      passed: true, elapsedMs: 0.9, totalFrames: 1800,
      compiledTimeline: [
        { frame: 0, action: 'deploy', unitId: 'char_151_myrtle', actionId: 'A1', cost: 8, dpAfter: 10 },
        { frame: 270, action: 'skill', unitId: 'char_151_myrtle', actionId: 'A2', detail: '支援号令 (DURATION)' },
        { frame: 355, action: 'deploy', unitId: 'char_2025_shu', actionId: 'A3', cost: 20, dpAfter: 4 },
        { frame: 510, action: 'skill_end', unitId: 'char_151_myrtle', detail: 'duration' },
        { frame: 648, action: 'deploy', unitId: 'char_4056_titi', actionId: 'A4', cost: 15, dpAfter: 8 },
        { frame: 811, action: 'skill', unitId: 'char_2025_shu', actionId: 'A6', detail: '离离枯荣 (DURATION)' },
        { frame: 918, action: 'skill', unitId: 'char_4056_titi', actionId: 'A5', detail: '旧日绽放 (DURATION)' },
        { frame: 1668, action: 'skill_end', unitId: 'char_4056_titi', detail: 'duration' },
        { frame: 1711, action: 'skill_end', unitId: 'char_2025_shu', detail: 'duration' },
      ],
      deployOrder: [
        { frame: 0, unitId: 'char_151_myrtle', charId: 'char_151_myrtle', cost: 8 },
        { frame: 355, unitId: 'char_2025_shu', charId: 'char_2025_shu', cost: 20 },
        { frame: 648, unitId: 'char_4056_titi', charId: 'char_4056_titi', cost: 15 },
      ],
      dpCurve: [
        { frame: 0, dp: 10 }, { frame: 270, dp: 22 }, { frame: 355, dp: 4 },
        { frame: 510, dp: 24 }, { frame: 648, dp: 8 }, { frame: 960, dp: 26 }, { frame: 1800, dp: 48 },
      ],
      controlGaps: [], immuneConflicts: [], violations: [],
      metrics: { minDpMargin: 4, vanguardDpSurplus: 6, killMargins: [], maxControlGapFrames: 0 },
      failureFrameSnapshot: null,
    };
    return { demoPlaybook, demoSim };
  }

  // ==================== Navigation, Right Pane & Sub-Tabs ====================
  function setRightPaneOpen(open, targetRightTab, targetSubtab) {
    S.rightPaneOpen = !!open;
    const layout = $('cockpit-layout');
    if (layout) layout.classList.toggle('right-closed', !S.rightPaneOpen);
    const btn = $('btn-toggle-right-pane');
    if (btn) {
      btn.classList.toggle('active', S.rightPaneOpen);
      btn.textContent = S.rightPaneOpen ? '词条面板' : '+ 词条面板';
    }
    if (targetRightTab) switchRightTab(targetRightTab);
    if (targetSubtab) switchSubtab(targetSubtab);
    requestAnimationFrame(() => {
      if (S.timelineCanvas) S.timelineCanvas.dirty = true;
      if (S.tacticalMap) S.tacticalMap.draw();
    });
  }

  function switchRightTab(tab) {
    const target = tab === 'inspector' ? 'inspector' : 'runes';
    S.activeRightTab = target;
    document.querySelectorAll('#right-pane .seg-tab').forEach((b) => b.classList.toggle('active', b.dataset.rtab === target));
    document.querySelectorAll('#right-pane .right-tab-pane').forEach((p) => p.classList.toggle('active', p.id === `rtab-${target}`));
  }

  function switchSubtab(sub) {
    S.activeSubtab = sub;
    document.querySelectorAll('#rtab-inspector .mini-subtab').forEach((b) => b.classList.toggle('active', b.dataset.subtab === sub));
    document.querySelectorAll('#rtab-inspector .subtab-pane').forEach((p) => p.classList.toggle('active', p.id === `subtab-${sub}`));
  }

  function switchTab(tab) {
    let target = String(tab || 'cockpit').toLowerCase();
    const forceRunesExpanded = target === 'map';
    if (target === 'timeline' || target === 'map') target = 'cockpit';
    if (!['cockpit', 'roster', 'runtime'].includes(target)) target = 'cockpit';

    S.activeTab = target;
    hideFloatingTooltip();
    closeMapPopover();

    document.querySelectorAll('.rail-btn').forEach((btn) => {
      const on = btn.dataset.tab === target;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.dataset.tabPane === target);
    });

    if (target === 'cockpit') {
      if (forceRunesExpanded) setRightPaneOpen(true, 'runes');
      requestAnimationFrame(() => {
        if (S.timelineCanvas) S.timelineCanvas.dirty = true;
        renderCockpitMap();
      });
    } else if (target === 'roster') {
      if (!S.probeReport && api && S.playbook) runDowngradeProbe();
      refreshAccountsList();
    } else if (target === 'runtime') {
      refreshRuntimeStatus();
    }
  }

  function switchRtTray(tab) {
    S.activeRtTray = tab;
    document.querySelectorAll('.secondary-tray .seg-tab').forEach((b) => b.classList.toggle('active', b.dataset.rttray === tab));
    document.querySelectorAll('.rttray-pane').forEach((p) => p.classList.toggle('active', p.id === `rttray-${tab}`));
    const isSandbox = tab === 'sandbox';
    $('rt-tt-pill').classList.toggle('hidden', isSandbox);
    $('sandbox-bytes').classList.toggle('hidden', !isSandbox);
    $('sandbox-tokens').classList.toggle('hidden', !isSandbox);
  }

  // ==================== Operator Bundle & Stats Resolution ====================
  async function ensureOperatorBundle(charId) {
    if (!charId) return null;
    if (S.operatorBundles.has(charId)) return S.operatorBundles.get(charId);
    if (!api) return null;
    try {
      const b = await api.getOperatorBundle(charId);
      if (b) S.operatorBundles.set(charId, b);
      return b;
    } catch (err) {
      console.warn('getOperatorBundle failed', charId, err);
      return null;
    }
  }

  async function resolveUnitStats(op) {
    const charId = op.charId || op.presetId || (op.stats && op.stats.charId);
    const bundle = charId ? S.operatorBundles.get(charId) : null;
    const summary = charId ? S.operatorSummaryMap.get(charId) : null;
    if (bundle && bundle.operator) {
      op.nameZh = op.nameZh || bundle.operator.nameZh || bundle.operator.name_zh;
      op.profession = op.profession || bundle.operator.profession;
      op.rarity = op.rarity || bundle.operator.rarity;
    } else if (summary) {
      op.nameZh = op.nameZh || summary.nameZh;
      op.profession = op.profession || summary.profession;
      op.rarity = op.rarity || summary.rarity;
    }
    if (!api || !charId) return op.stats || null;
    try {
      const st = await api.resolveOperatorStats(charId, op.build || {});
      if (st) {
        S.resolvedStats.set(op.unitId || charId, st);
        op.nameZh = op.nameZh || st.nameZh;
        op.profession = op.profession || st.profession;
        op.rarity = op.rarity || st.rarity || (summary && summary.rarity) || 6;
      }
      return st;
    } catch (_) {
      return op.stats || null;
    }
  }

  // ==================== Live Playhead Battlefield Interpolation ====================
  function toCoord(p) {
    if (!p) return null;
    if (Array.isArray(p)) return [Number(p[0]), Number(p[1])];
    return [Number(p.col != null ? p.col : (p.x || 0)), Number(p.row != null ? p.row : (p.y || 0))];
  }

  function estimateRouteFrames(route, moveSpeed, moveMult) {
    if (!route) return 600;
    const step = (Number(moveSpeed) || 1) * (Number(moveMult) || 0.5) / FPS;
    if (step <= 0) return Infinity;
    let pos = toCoord(route.startPosition || route.start) || [0, 0];
    let t = 0;
    const cps = Array.isArray(route.checkpoints) ? route.checkpoints : [];
    for (const cp of cps) {
      const tp = String(cp.type || 'MOVE');
      if ((tp === 'MOVE' || tp === 'PATROL_MOVE' || cp.type === 0) && cp.position) {
        const np = toCoord(cp.position);
        t += Math.ceil(Math.hypot(np[0] - pos[0], np[1] - pos[1]) / step);
        pos = np;
      } else if (tp === 'WAIT_FOR_SECONDS') {
        t += Math.round(Number(cp.time || 0) * FPS);
      } else if (tp === 'WAIT_CURRENT_FRAGMENT_TIME' || tp === 'WAIT_CURRENT_WAVE_TIME') {
        t = Math.max(t, Math.round(Number(cp.time || 0) * FPS));
      } else if (tp === 'APPEAR_AT_POS' && cp.position) {
        pos = toCoord(cp.position);
      }
    }
    const end = toCoord(route.endPosition || route.end);
    if (end) t += Math.ceil(Math.hypot(end[0] - pos[0], end[1] - pos[1]) / step);
    return t;
  }

  function interpolateRouteAtElapsed(route, moveSpeed, moveMult, elapsedFrames) {
    if (!route) return null;
    const step = Math.max(0.002, (Number(moveSpeed) || 0.8) * (Number(moveMult) || 0.5) / FPS);
    let pos = toCoord(route.startPosition || route.start) || [0, 0];
    let rem = Math.max(0, Number(elapsedFrames) || 0);
    let hidden = false;

    const segments = [];
    const cps = Array.isArray(route.checkpoints) ? route.checkpoints : [];
    for (const cp of cps) {
      const tp = String(cp.type || 'MOVE');
      if ((tp === 'MOVE' || tp === 'PATROL_MOVE' || cp.type === 0) && cp.position) {
        segments.push({ kind: 'move', to: toCoord(cp.position) });
      } else if (tp === 'WAIT_FOR_SECONDS') {
        segments.push({ kind: 'wait', frames: Math.round(Number(cp.time || 0) * FPS) });
      } else if (tp === 'WAIT_CURRENT_FRAGMENT_TIME' || tp === 'WAIT_CURRENT_WAVE_TIME') {
        segments.push({ kind: 'wait_until', frame: Math.round(Number(cp.time || 0) * FPS) });
      } else if (tp === 'DISAPPEAR') {
        segments.push({ kind: 'hide' });
      } else if (tp === 'APPEAR_AT_POS' && cp.position) {
        segments.push({ kind: 'appear', to: toCoord(cp.position) });
      }
    }
    const end = toCoord(route.endPosition || route.end);
    if (end) segments.push({ kind: 'move', to: end });

    let t = 0;
    for (const seg of segments) {
      if (seg.kind === 'hide') { hidden = true; continue; }
      if (seg.kind === 'appear') { hidden = false; pos = seg.to; continue; }
      if (seg.kind === 'wait') {
        if (rem <= seg.frames) return hidden ? null : { col: pos[0], row: pos[1], done: false };
        rem -= seg.frames;
        t += seg.frames;
      } else if (seg.kind === 'wait_until') {
        const waitF = Math.max(0, seg.frame - t);
        if (rem <= waitF) return hidden ? null : { col: pos[0], row: pos[1], done: false };
        rem -= waitF;
        t += waitF;
      } else if (seg.kind === 'move' && seg.to) {
        const dist = Math.hypot(seg.to[0] - pos[0], seg.to[1] - pos[1]);
        const needF = dist / step;
        if (rem <= needF && needF > 0) {
          const frac = rem / needF;
          return hidden ? null : {
            col: pos[0] + (seg.to[0] - pos[0]) * frac,
            row: pos[1] + (seg.to[1] - pos[1]) * frac,
            done: false,
          };
        }
        rem -= needF;
        t += needF;
        pos = seg.to;
      }
    }
    return hidden ? null : { col: pos[0], row: pos[1], done: true };
  }

  function dpAtFrame(frame) {
    const curve = (S.simResult && S.simResult.dpCurve) || [];
    if (!curve.length) return (S.playbook && S.playbook.stage && S.playbook.stage.options && S.playbook.stage.options.initialCost) || 10;
    let lo = 0;
    let hi = curve.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (curve[mid].frame <= frame) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return curve[ans].dp;
  }

  function computeBattlefieldSnapshot(frame) {
    const f = Math.max(0, Number(frame) || 0);
    const ops = playbookOps();
    const tl = (S.simResult && S.simResult.compiledTimeline) || [];

    // 1) Operator live state at `f`
    const opState = new Map();
    for (const op of ops) {
      opState.set(op.unitId, {
        deployed: false,
        retreated: false,
        deployFrame: null,
        skillActive: false,
        skillIsPerm: false,
        skillIsBurst: false,
        sleeping: false,
      });
    }
    // Capture first planned deploy frame for every operator
    for (const ev of tl) {
      if (ev.action === 'deploy' && ev.unitId && opState.has(ev.unitId)) {
        const st = opState.get(ev.unitId);
        if (st.deployFrame == null) st.deployFrame = ev.frame;
      }
    }

    // Track enemy lifecycle & status events up to `f`
    const enemyKilledAt = new Map();
    const enemyLeakedAt = new Map();
    const enemyStatusAt = new Map();
    const enemyReturnPos = new Map();

    for (const ev of tl) {
      if (ev.action === 'enemy_killed' && ev.enemyId) enemyKilledAt.set(ev.enemyId, ev.frame);
      if (ev.action === 'enemy_leaked' && ev.enemyId) enemyLeakedAt.set(ev.enemyId, ev.frame);
      if (ev.frame > f) continue;

      if (ev.unitId && opState.has(ev.unitId)) {
        const st = opState.get(ev.unitId);
        if (ev.action === 'deploy') {
          st.deployed = true;
          st.retreated = false;
          st.skillActive = false;
        } else if (ev.action === 'retreat') {
          st.deployed = false;
          st.retreated = true;
          st.skillActive = false;
          st.sleeping = false;
        } else if (ev.action === 'skill' || ev.action === 'auto_skill') {
          const detail = String(ev.detail || '');
          const isBurst = detail.includes('INSTANT') || detail.includes('POWER_STRIKE');
          if (isBurst) {
            if (f - ev.frame <= 28) {
              st.skillActive = true;
              st.skillIsBurst = true;
              st.skillIsPerm = false;
            }
          } else {
            st.skillActive = true;
            st.skillIsBurst = false;
            st.skillIsPerm = detail.includes('PERMANENT');
          }
        } else if (ev.action === 'skill_end') {
          st.skillActive = false;
          st.skillIsBurst = false;
          st.skillIsPerm = false;
        } else if (ev.action === 'friendly_control') {
          const m = /until\s+(\d+)/.exec(String(ev.detail || ''));
          const until = m ? Number(m[1]) : ev.frame + 180;
          if (f <= until) st.sleeping = true;
        }
      }

      if (ev.enemyId) {
        if (ev.action === 'element_burst' && f - ev.frame <= 120) {
          enemyStatusAt.set(ev.enemyId, 'burst');
        } else if (ev.action === 'teleport_return' && f - ev.frame <= 75) {
          enemyStatusAt.set(ev.enemyId, 'teleport');
          const tm = /\((\d+)\s*,\s*(\d+)\)/.exec(String(ev.detail || ''));
          if (tm) enemyReturnPos.set(ev.enemyId, { col: Number(tm[1]), row: Number(tm[2]), frame: ev.frame });
        }
      }
    }

    const squadMarkers = ops.map((o) => {
      const m = getOpMeta(o.unitId);
      const st = opState.get(o.unitId) || {};
      return {
        unitId: o.unitId,
        charId: m.charId,
        nameZh: m.nameZh,
        tile: o.tile,
        profession: m.profession,
        rarity: m.rarity,
        direction: o.direction || 'RIGHT',
        skillIndex: m.skillIndex,
        skillId: m.skillId,
        deployed: st.deployed,
        retreated: st.retreated,
        deployFrame: st.deployFrame,
        skillActive: st.skillActive,
        skillIsPerm: st.skillIsPerm,
        skillIsBurst: st.skillIsBurst,
        sleeping: st.sleeping,
      };
    });

    // 2) Live Walking Enemies at `f` (with real effective rangeRadius under active crisis runes!)
    const liveEnemies = [];
    const mm = (S.playbook && S.playbook.stage && S.playbook.stage.options && S.playbook.stage.options.moveMultiplier)
      || (S.stageBundle && S.stageBundle.moveMultiplier) || 0.5;
    const { flat: activeFlatRunes } = getSelectedRunesExpanded();
    const stageEnemiesList = (S.stageBundle && S.stageBundle.enemies) || [];
    const stageEnemyById = new Map(stageEnemiesList.map((se) => [se.enemyId || se.enemy_id || se.id, se]));
    const rangeCache = new Map();
    const resolveEnemyRange = (eid, fallbackEnemy) => {
      if (rangeCache.has(eid)) return rangeCache.get(eid);
      const src = stageEnemyById.get(eid) || fallbackEnemy || {};
      const st = computeEffectiveEnemyStats(src, activeFlatRunes);
      const info = {
        rangeRadius: st.eff.rangeRadius || 0,
        baseRangeRadius: st.base.rangeRadius || 0,
        rangeMul: st.rangeMul || 1,
        applyWay: st.applyWay || '',
      };
      rangeCache.set(eid, info);
      return info;
    };

    const pbEnemies = (S.playbook && Array.isArray(S.playbook.enemies) && S.playbook.enemies.length)
      ? S.playbook.enemies
      : null;

    if (pbEnemies) {
      for (const e of pbEnemies) {
        const instId = e.id || e.enemyId;
        const sf = Number(e.spawnFrame || 0);
        if (f < sf) continue;
        const killF = enemyKilledAt.get(instId);
        const leakF = enemyLeakedAt.get(instId);
        if (killF != null && f >= killF) continue;
        if (leakF != null && f >= leakF) continue;

        const ms = Number((e.attributes && e.attributes.moveSpeed) || 0.8);
        const ret = enemyReturnPos.get(instId);
        let pos;
        if (ret && f - ret.frame < 45) {
          pos = { col: ret.col, row: ret.row, done: false };
        } else {
          pos = interpolateRouteAtElapsed(e.route, ms, mm, f - sf);
        }
        if (!pos || pos.done) continue;

        // Smooth visual HP ratio as enemy approaches kill frame
        let hpRatio = 1;
        if (killF != null && killF > sf) {
          const engageStart = Math.max(sf + 30, killF - 360);
          if (f > engageStart) {
            hpRatio = Math.max(0.08, 1 - ((f - engageStart) / Math.max(1, killF - engageStart)) * 0.9);
          }
        }
        const eid = e.enemyId || instId;
        const rInfo = resolveEnemyRange(eid, e);
        liveEnemies.push({
          id: instId,
          enemyId: eid,
          name: e.name || eid,
          level: e.level || 'NORMAL',
          col: pos.col,
          row: pos.row,
          hpRatio,
          status: enemyStatusAt.get(instId) || null,
          rangeRadius: rInfo.rangeRadius,
          baseRangeRadius: rInfo.baseRangeRadius,
          rangeMul: rInfo.rangeMul,
          applyWay: rInfo.applyWay,
        });
      }
    } else if (S.stageBundle) {
      // Fallback for stages without explicit playbook enemies: interpolate from stage waves + routes!
      const routesRaw = S.stageBundle.routes;
      const routes = Array.isArray(routesRaw) ? routesRaw : (routesRaw && Array.isArray(routesRaw.routes) ? routesRaw.routes : []);
      const waveRows = computeStageWaveRows();
      for (const w of waveRows.slice(0, 40)) {
        if (f < w.spawnFrame || (w.exitFrame != null && f >= w.exitFrame)) continue;
        const rt = routes[w.routeIndex];
        if (!rt) continue;
        const ms = w.effSpeed / Math.max(0.01, mm);
        const pos = interpolateRouteAtElapsed(rt, ms, mm, f - w.spawnFrame);
        if (!pos || pos.done) continue;
        const rInfo = resolveEnemyRange(w.enemyKey, null);
        liveEnemies.push({
          id: `${w.waveLabel}_${w.enemyKey}`,
          enemyId: w.enemyKey,
          name: w.enemyName,
          level: w.level,
          col: pos.col,
          row: pos.row,
          hpRatio: 1,
          status: null,
          rangeRadius: rInfo.rangeRadius,
          baseRangeRadius: rInfo.baseRangeRadius,
          rangeMul: rInfo.rangeMul,
          applyWay: rInfo.applyWay,
        });
        if (liveEnemies.length >= 10) break;
      }
    }

    return { squadMarkers, liveEnemies };
  }

  function pickDefaultPlayheadFrame(pb, sim) {
    const total = Math.max(900, (sim && Number(sim.totalFrames)) || 1800);
    const tl = (sim && sim.compiledTimeline) || [];
    if (!tl.length) return 540;
    const minF = Math.round(total * 0.18);
    const maxF = Math.round(total * 0.72);
    let bestF = Math.min(total - 60, 540);
    let bestScore = -1;
    for (let f = minF; f <= maxF; f += 30) {
      const snap = computeBattlefieldSnapshot(f);
      const deployed = snap.squadMarkers.filter((m) => m.deployed).length;
      const activeSkills = snap.squadMarkers.filter((m) => m.deployed && m.skillActive).length;
      const enemies = snap.liveEnemies.length;
      const score = deployed * 2 + activeSkills * 3.5 + enemies * 3.2;
      if (score > bestScore) {
        bestScore = score;
        bestF = f;
      }
    }
    return bestF;
  }

  function updatePlayheadReadouts() {
    const f = Math.round(S.playheadFrame);
    const clk = `${fmtClock(f)} · ${f}帧`;
    const dp = dpAtFrame(f);
    const topClk = $('top-playhead-clock');
    if (topClk) topClk.textContent = clk;
    const mapClk = $('map-clock-readout');
    if (mapClk) mapClk.textContent = clk;
    const mapDp = $('map-dp-readout');
    if (mapDp) mapDp.textContent = dp != null ? `${Math.floor(dp)} 费` : '-- 费';
  }

  function setPlayheadFrame(frame, opts) {
    const o = opts || {};
    const total = Math.max(900, (S.simResult && Number(S.simResult.totalFrames)) || 1800);
    S.playheadFrame = Math.max(0, Math.min(total, Number(frame) || 0));
    updatePlayheadReadouts();
    if (!o.fromTimeline && S.timelineCanvas) {
      S.timelineCanvas.setPlayhead(S.playheadFrame);
    }
    if (S.tacticalMap) {
      const snap = computeBattlefieldSnapshot(S.playheadFrame);
      S.tacticalMap.setLiveSnapshot(snap.squadMarkers, snap.liveEnemies);
    }
  }

  function updatePlayButtonsUi() {
    const topBtn = $('btn-top-play');
    const topGlyph = $('top-play-glyph');
    const mapBtn = $('btn-play-toggle');
    const mapGlyph = $('map-play-glyph');
    const mapLbl = $('map-play-label');
    if (topBtn) topBtn.classList.toggle('playing', S.isPlaying);
    if (topGlyph) topGlyph.textContent = S.isPlaying ? '⏸' : '▶';
    if (mapBtn) mapBtn.classList.toggle('playing', S.isPlaying);
    if (mapGlyph) mapGlyph.textContent = S.isPlaying ? '⏸' : '▶';
    if (mapLbl) mapLbl.textContent = S.isPlaying ? '暂停' : '播放';
  }

  function setPlaying(playing) {
    S.isPlaying = !!playing;
    updatePlayButtonsUi();
    if (S._playRaf) {
      cancelAnimationFrame(S._playRaf);
      S._playRaf = null;
    }
    if (!S.isPlaying) return;
    S._playLastTs = performance.now();
    const total = Math.max(900, (S.simResult && Number(S.simResult.totalFrames)) || 1800);
    const step = (now) => {
      if (!S.isPlaying) return;
      const dt = Math.min(0.1, (now - S._playLastTs) / 1000);
      S._playLastTs = now;
      let nextF = S.playheadFrame + dt * FPS;
      if (nextF >= total) nextF = 0;
      setPlayheadFrame(nextF);
      S._playRaf = requestAnimationFrame(step);
    };
    S._playRaf = requestAnimationFrame(step);
  }

  // ==================== Wave Anchors & Simulation ====================
  function computeWaveAnchors() {
    const anchors = [];
    if (S.playbook && Array.isArray(S.playbook.enemies) && S.playbook.enemies.length) {
      const mm = (S.playbook.stage && S.playbook.stage.options && S.playbook.stage.options.moveMultiplier) || 0.5;
      for (const e of S.playbook.enemies) {
        const ms = Number((e.attributes && e.attributes.moveSpeed) || 1);
        const sf = Math.round(Number(e.spawnFrame || 0));
        const dur = estimateRouteFrames(e.route, ms, mm);
        anchors.push({
          enemyId: e.id || e.enemyId,
          enemyTypeId: e.enemyId || e.id,
          label: e.name || e.enemyId,
          level: e.level || 'NORMAL',
          spawnFrame: sf,
          exitFrame: Number.isFinite(dur) ? sf + dur : null,
        });
      }
      return anchors;
    }
    const rows = computeStageWaveRows();
    for (const r of rows.slice(0, 60)) {
      anchors.push({
        enemyId: r.enemyKey,
        enemyTypeId: r.enemyKey,
        label: r.enemyName,
        level: r.level,
        spawnFrame: r.spawnFrame,
        exitFrame: r.exitFrame,
      });
    }
    return anchors;
  }

  function collectAggroInversions() {
    if (!S.probeReport) return [];
    const alerts = S.probeReport.alerts || (S.probeReport.layer1 && S.probeReport.layer1.alerts) || [];
    const out = [];
    for (const a of alerts) {
      if (a && a.code === 'DEPLOY_ORDER_INVERSION' && Array.isArray(a.inversions)) out.push(...a.inversions);
    }
    return out;
  }

  async function runSimulation(opts) {
    if (!S.playbook) return null;
    const seq = ++S.simSeq;
    syncActiveRunesToPlaybook();

    let res = null;
    if (api) {
      try {
        res = await api.simulatePlaybook(S.playbook, opts || {});
      } catch (err) {
        toast(`仿真失败：${err.message || err}`, 'err');
        return null;
      }
    } else {
      res = S.simResult;
    }
    if (seq !== S.simSeq) return res;

    S.simResult = res;
    updateTimelineMetrics();
    renderDiagnostics();

    // Auto-switch right pane to diagnostics ONLY when there are actual errors
    if (res && !res.passed) {
      setRightPaneOpen(true, 'inspector', 'diag');
    }

    if (S.timelineCanvas) {
      S.timelineCanvas.setData({
        playbook: S.playbook,
        skillIdByUnit: buildSkillIdMap(),
        simResult: S.simResult,
        waveAnchors: computeWaveAnchors(),
        aggroInversions: collectAggroInversions(),
        selectedActionId: S.selectedActionId,
        selectedUnitId: S.selectedUnitId,
        playheadFrame: S.playheadFrame,
      });
    }
    updatePlayheadReadouts();
    await renderCockpitMap();
    return res;
  }

  function updateTimelineMetrics() {
    const r = S.simResult;
    const { score } = getSelectedRunesExpanded();

    const tDot = $('telemetry-dot');
    const tStatus = $('telemetry-status');
    const tMs = $('telemetry-ms');
    const tDp = $('telemetry-dp');
    const tScore = $('telemetry-score');
    const fEl = $('metric-total-frames');
    const vgEl = $('metric-vanguard-dp');
    const ribText = $('ribbon-summary-text');
    const badge = $('diag-badge');

    if (tScore) tScore.textContent = `词条 ${score}分`;
    const tabScore = $('crisis-total-score');
    if (tabScore) tabScore.textContent = `${score}分`;

    if (!r) {
      if (tDot) tDot.className = 't-dot';
      if (tStatus) tStatus.textContent = '未仿真';
      return;
    }

    const ms = Number(r.elapsedMs || 0).toFixed(1);
    const totalF = Number(r.totalFrames || 0);
    const m = r.metrics || {};
    const minDp = m.minDpMargin != null ? m.minDpMargin : null;
    const dpStr = minDp != null ? `${minDp >= 0 ? '+' : ''}${minDp}` : '--';
    const vgDp = m.vanguardDpSurplus;
    const gaps = (r.controlGaps || []).length;
    const imm = (r.immuneConflicts || []).length;
    const errs = (r.violations || []).filter((v) => v.severity === 'error').length;
    const enemySum = Array.isArray(r.enemySummary) ? r.enemySummary : [];
    const totalEnemies = enemySum.length;
    const totalKilled = enemySum.filter((e) => !e.alive).length;
    const kills = m.killMargins || [];
    const killsOk = kills.filter((k) => k.killFrame != null && k.marginFrames >= 0).length;
    const totalIssues = errs + gaps + imm;

    if (tDot) tDot.className = `t-dot ${r.passed ? 'pass' : 'fail'}`;
    if (tStatus) tStatus.textContent = r.passed ? '通过' : `破轴(${totalIssues})`;
    if (tMs) tMs.textContent = `${ms}ms`;
    if (tDp) tDp.textContent = `余费 ${dpStr}`;
    if (fEl) fEl.textContent = `${totalF}帧`;

    if (vgEl) {
      if (typeof vgDp === 'number') {
        vgEl.textContent = `先锋 ${vgDp >= 0 ? '+' : ''}${vgDp}`;
        vgEl.classList.remove('hidden');
      } else {
        vgEl.classList.add('hidden');
      }
    }

    if (ribText) {
      const killSeg = totalEnemies > 0
        ? ` · ${totalKilled}/${totalEnemies}杀`
        : (kills.length ? ` · ${killsOk}/${kills.length}杀` : '');
      if (r.passed) {
        ribText.textContent = `✓ 通过 · ${gaps}缝${killSeg}`;
        ribText.className = 'tl-status-chip pass';
      } else {
        ribText.textContent = `✕ ${totalIssues}异常 · ${gaps}缝${killSeg}`;
        ribText.className = 'tl-status-chip fail';
      }
    }

    if (badge) {
      badge.textContent = String(totalIssues);
      badge.className = `pill-count mono ${totalIssues > 0 ? 'has-err' : 'has-ok'}`;
    }
  }

  // ==================== Left Pane: Slim Avatar + Real Skill Icon Squad Dock ====================
  function renderSquadList() {
    const container = $('squad-list');
    const ops = playbookOps();
    $('squad-count-badge').textContent = `${ops.length}/13`;
    if (!ops.length) {
      container.innerHTML = '<div class="empty-hint">搜索干员/外号（EW、叔叔、酒神、缇缇）加入编队</div>';
      populateActionUnitSelect();
      return;
    }

    if (window.MujicaIcons) {
      window.MujicaIcons.preloadAvatars(ops.map((o) => o.charId || o.presetId || o.unitId));
      window.MujicaIcons.preloadSkills(ops.map((o) => getOpMeta(o.unitId).skillId).filter(Boolean));
    }

    container.innerHTML = '';
    for (const op of ops) {
      const row = document.createElement('div');
      row.className = `squad-row${S.selectedUnitId === op.unitId ? ' selected' : ''}`;
      row.dataset.unitId = op.unitId;
      row.draggable = true;
      row.innerHTML = buildSquadRowHtml(op);
      bindSquadRowEvents(row, op);
      container.appendChild(row);
    }
    hydrateIconImages(container);
    populateActionUnitSelect();
  }

  function buildSquadRowHtml(op) {
    const b = op.build || { elite: 2, level: 90, potential: 6, skillIndex: 1, skillLevel: 10, moduleId: null, moduleLevel: 0 };
    const st = S.resolvedStats.get(op.unitId) || op.stats || {};
    const meta = getOpMeta(op.unitId);
    const bundle = S.operatorBundles.get(meta.charId);
    const validMods = bundle ? filterValidModules(bundle.modules) : [];
    const curMod = validMods.find((m) => m.equipId === b.moduleId || m.typeName === b.moduleId || m.branch === b.moduleId);

    const pot = b.potential != null ? b.potential : 6;
    const sIdx = meta.skillIndex || 1;
    const sLv = b.skillLevel != null ? b.skillLevel : 10;
    const modLv = b.moduleLevel || 0;
    const modTxt = modLv > 0 ? `模${modLv}${curMod ? curMod.branch : ''}` : (validMods.length ? '模0' : '—');
    const dpTxt = st.cost != null ? `${st.cost}费` : '--费';

    return `
      ${renderAvatarWithSkillHtml(meta.charId, {
        size: 42,
        skillSize: 20,
        nameZh: meta.nameZh,
        profession: meta.profession,
        rarity: meta.rarity,
        skillId: meta.skillId,
        skillIndex: sIdx,
        skillClickable: true,
        showRarity: true,
      })}
      <div class="squad-row-body">
        <div class="squad-line-1">
          <span class="squad-op-name">${esc(meta.nameZh)}</span>
          <span class="dp-pill" data-dp-pill="1">${esc(dpTxt)}</span>
          <button class="squad-remove-btn" data-remove="1" title="移除">×</button>
        </div>
        <div class="squad-line-2">
          <span class="cap-pill ${pot === 6 ? 'pot-max' : 'pot-low'}" data-cap="potential" title="滚轮/点击调潜能 (1..6)">潜${pot}</span>
          <span class="cap-pill skill-p" data-cap="skillLevel" title="滚轮/点击调专精 (7级..专3)">${fmtSkillLv(sLv)}</span>
          <span class="cap-pill ${modLv > 0 ? 'mod-p' : 'mod-off'}" data-cap="module" title="滚轮/点击切换模组">${esc(modTxt)}</span>
          <span class="cap-pill skill-p" data-cap="skillIndex" title="点击/滚轮切换 1/2/3 技能">${sIdx}技</span>
        </div>
      </div>
    `;
  }

  /** In-place DOM update on wheel/click so hover & focus are NEVER disrupted (<5ms!). */
  function updateSquadRowInPlace(unitId) {
    const row = document.querySelector(`.squad-row[data-unit-id="${CSS.escape(unitId)}"]`);
    const op = playbookOps().find((o) => o.unitId === unitId);
    if (!row || !op) return;
    const b = op.build || {};
    const st = S.resolvedStats.get(op.unitId) || op.stats || {};
    const meta = getOpMeta(op.unitId);
    const bundle = S.operatorBundles.get(meta.charId);
    const validMods = bundle ? filterValidModules(bundle.modules) : [];
    const curMod = validMods.find((m) => m.equipId === b.moduleId || m.typeName === b.moduleId || m.branch === b.moduleId);
    const pot = b.potential != null ? b.potential : 6;
    const modLv = b.moduleLevel || 0;

    const dpEl = row.querySelector('[data-dp-pill]');
    if (dpEl) dpEl.textContent = st.cost != null ? `${st.cost}费` : '--费';
    const cPot = row.querySelector('[data-cap="potential"]');
    if (cPot) { cPot.textContent = `潜${pot}`; cPot.className = `cap-pill ${pot === 6 ? 'pot-max' : 'pot-low'}`; }
    const cSl = row.querySelector('[data-cap="skillLevel"]');
    if (cSl) cSl.textContent = fmtSkillLv(b.skillLevel != null ? b.skillLevel : 10);
    const cMod = row.querySelector('[data-cap="module"]');
    if (cMod) {
      cMod.textContent = modLv > 0 ? `模${modLv}${curMod ? curMod.branch : ''}` : (validMods.length ? '模0' : '—');
      cMod.className = `cap-pill ${modLv > 0 ? 'mod-p' : 'mod-off'}`;
    }
    const cSi = row.querySelector('.cap-pill[data-cap="skillIndex"]');
    if (cSi) cSi.textContent = `${meta.skillIndex}技`;

    // Swap overlapped real 20x20 skill icon live!
    const skBox = row.querySelector('.skill-icon-overlap');
    if (skBox) {
      const fb = skBox.querySelector('.skill-icon-fb');
      if (fb) fb.textContent = `${meta.skillIndex}技`;
      skBox.title = `${meta.skillIndex}技能 · 点击切换`;
      const img = skBox.querySelector('img.skill-icon-img');
      const nextUrl = skillIconUrl(meta.skillId);
      if (img && nextUrl) {
        img.classList.remove('is-loaded', 'is-broken');
        img.src = nextUrl;
      } else if (!img && nextUrl) {
        const newImg = document.createElement('img');
        newImg.className = 'skill-icon-img';
        newImg.alt = `${meta.skillIndex}技`;
        newImg.src = nextUrl;
        skBox.appendChild(newImg);
      }
      hydrateIconImages(skBox);
    }
  }

  function bindSquadRowEvents(row, op) {
    row.addEventListener('click', (e) => {
      if (e.target.closest('[data-remove]')) {
        e.stopPropagation();
        removeOperatorFromSquad(op.unitId);
        return;
      }
      const cap = e.target.closest('[data-cap]');
      if (cap) {
        e.stopPropagation();
        adjustOperatorCapsule(op, cap.dataset.cap, cap.dataset.cap === 'skillIndex' ? 1 : -1, true);
        return;
      }
      selectOperator(op.unitId, false);
    });

    row.querySelectorAll('[data-cap]').forEach((capEl) => {
      capEl.addEventListener('wheel', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const dir = e.deltaY < 0 ? 1 : -1;
        adjustOperatorCapsule(op, capEl.dataset.cap, dir, false);
      }, { passive: false });
    });

    // Direct Visual Authoring: Drag operator portrait straight onto Tactical Map tiles!
    row.addEventListener('dragstart', (e) => {
      const meta = getOpMeta(op.unitId);
      S.draggingOp = { unitId: op.unitId, charId: meta.charId, position: meta.position, nameZh: meta.nameZh };
      row.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'copyMove';
        e.dataTransfer.setData('application/x-mujica-op', op.unitId);
        e.dataTransfer.setData('text/plain', op.unitId);
      }
      if (S.tacticalMap) {
        S.tacticalMap.setDragState({ position: meta.position, unitId: op.unitId, hoverTile: null });
      }
    });

    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      S.draggingOp = null;
      if (S.tacticalMap) S.tacticalMap.setDragState(null);
    });
  }

  async function adjustOperatorCapsule(op, kind, dir, wrap) {
    if (!op.build) op.build = { elite: 2, level: 90, potential: 6, trust: 100, skillIndex: 1, skillLevel: 10, moduleId: null, moduleLevel: 0 };
    const b = op.build;
    const bundle = await ensureOperatorBundle(op.charId);
    const maxPhase = bundle && bundle.phases && bundle.phases.length ? bundle.phases[bundle.phases.length - 1] : null;
    const maxLevel = (maxPhase && (maxPhase.maxLevel || maxPhase.max_level)) || 90;

    if (kind === 'potential') {
      let next = (b.potential || 6) + dir;
      if (wrap) next = next < 1 ? 6 : (next > 6 ? 1 : next);
      else next = Math.max(1, Math.min(6, next));
      b.potential = next;
    } else if (kind === 'level') {
      const step = dir > 0 ? 10 : -10;
      let next = (b.level || maxLevel) + step;
      next = Math.max(1, Math.min(maxLevel, next));
      b.level = next;
    } else if (kind === 'skillIndex') {
      const maxS = (bundle && bundle.skills && bundle.skills.length) || 3;
      let next = (b.skillIndex || op.skillIndex || 1) + (wrap ? 1 : dir);
      if (next > maxS) next = 1;
      if (next < 1) next = maxS;
      b.skillIndex = next;
      op.skillIndex = next;
    } else if (kind === 'skillLevel') {
      let next = (b.skillLevel || 10) + dir;
      if (wrap) next = next < 7 ? 10 : (next > 10 ? 7 : next);
      else next = Math.max(7, Math.min(10, next));
      b.skillLevel = next;
    } else if (kind === 'module') {
      const validMods = bundle ? filterValidModules(bundle.modules) : [];
      if (!validMods.length) {
        toast(`${opDisplayName(op.unitId)} 当前无合约可用模组`, 'warn');
        return;
      }
      const states = [{ moduleId: null, moduleLevel: 0 }];
      for (const m of validMods) {
        for (let lv = 1; lv <= 3; lv++) states.push({ moduleId: m.equipId, moduleLevel: lv });
      }
      let curIdx = states.findIndex((s) => s.moduleId === b.moduleId && s.moduleLevel === (b.moduleLevel || 0));
      if (curIdx < 0) curIdx = 0;
      let nextIdx = curIdx + (wrap ? 1 : dir);
      if (wrap) nextIdx = (nextIdx + states.length) % states.length;
      else nextIdx = Math.max(0, Math.min(states.length - 1, nextIdx));
      b.moduleId = states[nextIdx].moduleId;
      b.moduleLevel = states[nextIdx].moduleLevel;
      op.moduleId = b.moduleId;
    }

    pushUndoSnapshot('调整干员练度/模组');
    delete op.stats;
    await resolveUnitStats(op);
    updateSquadRowInPlace(op.unitId);
    await runSimulation();
    if (S.selectedUnitId === op.unitId && S.rightPaneOpen && S.activeRightTab === 'inspector' && S.activeSubtab === 'operator') {
      renderOperatorInspector(op.unitId);
    }
    if (S.popoverUnitId === op.unitId) {
      refreshMapPopoverContent(op.unitId);
    }
  }

  async function selectOperator(unitId, openInspector) {
    S.selectedUnitId = unitId;
    const op = playbookOps().find((o) => o.unitId === unitId);
    if (op) {
      S.mapRangeOpId = op.charId || op.unitId;
      if (Array.isArray(op.tile)) {
        S.mapSelectedTile = { col: Number(op.tile[0]), row: Number(op.tile[1]) };
      }
      S.mapDirection = op.direction || S.mapDirection || 'RIGHT';
    }
    document.querySelectorAll('.squad-row').forEach((c) => c.classList.toggle('selected', c.dataset.unitId === unitId));
    if (S.timelineCanvas) S.timelineCanvas.setSelection(S.selectedActionId, unitId);
    await renderCockpitMap();
    await renderOperatorInspector(unitId);
    if (openInspector) setRightPaneOpen(true, 'inspector', 'operator');
  }

  async function addOperatorToSquad(charId) {
    const ops = playbookOps();
    if (ops.some((o) => o.charId === charId)) {
      toast(`${opDisplayName(charId)} 已在编队中`, 'warn');
      return;
    }
    const bundle = await ensureOperatorBundle(charId);
    const opRec = (bundle && bundle.operator) || S.operatorSummaryMap.get(charId) || { charId, nameZh: charId };
    const phases = (bundle && bundle.phases) || [];
    const maxElite = Math.max(0, phases.length - 1);
    const maxLevel = phases[maxElite] ? (phases[maxElite].maxLevel || phases[maxElite].max_level || 90) : 90;
    const skills = (bundle && bundle.skills) || [];
    const preset = (bundle && bundle.preset) || S.presets.find((p) => p.charId === charId);
    const defaultSkillIndex = (preset && preset.defaultSkillIndex) || (skills.length ? (skills[skills.length - 1].skillIndex || skills.length) : 1);
    const validMods = bundle ? filterValidModules(bundle.modules) : [];
    const topMod = validMods.length ? validMods[0] : null;

    const entry = {
      unitId: charId,
      charId,
      presetId: preset ? preset.presetId : undefined,
      nameZh: opRec.nameZh || opRec.name_zh || charId,
      profession: opRec.profession || '',
      rarity: Number(opRec.rarity || 6),
      tile: null,
      direction: 'RIGHT',
      build: {
        charId,
        elite: maxElite,
        level: maxLevel,
        potential: 6,
        trust: 100,
        skillIndex: defaultSkillIndex,
        skillLevel: maxElite >= 2 ? 10 : 7,
        moduleId: topMod ? topMod.equipId : null,
        moduleLevel: topMod && maxElite >= 2 ? 3 : 0,
      },
    };
    ops.push(entry);
    await resolveUnitStats(entry);
    renderSquadList();
    selectOperator(entry.unitId, false);
    await runSimulation();
    toast(`已加入满配 ${entry.nameZh}，可直接拖头像上地图落子`, 'ok');
  }

  async function removeOperatorFromSquad(unitId) {
    S.playbook.operators = playbookOps().filter((o) => o.unitId !== unitId);
    S.playbook.actions = (S.playbook.actions || []).filter((a) => a.unitId !== unitId);
    if (S.selectedUnitId === unitId) S.selectedUnitId = null;
    if (S.popoverUnitId === unitId) closeMapPopover();
    renderSquadList();
    renderActionListMini();
    await runSimulation();
  }

  // ==================== Avatar-First Operator Search Dropdown ====================
  function bindOperatorSearch() {
    const input = $('op-search-input');
    const dd = $('op-search-results');
    let timer = null;

    const doSearch = async () => {
      const q = input.value.trim();
      if (!q) { dd.classList.add('hidden'); return; }
      let rows = [];
      if (api) {
        try {
          const res = await api.searchEntities(q, { limit: 14 });
          rows = (res && res.results ? res.results : []).filter((r) => !r.entityType || r.entityType === 'operator');
        } catch (err) {
          console.warn('searchEntities error', err);
        }
      }
      if (!rows.length && S.operatorsList.length) {
        const ql = q.toLowerCase();
        rows = S.operatorsList
          .filter((o) => (o.nameZh || '').toLowerCase().includes(ql) || (o.charId || '').toLowerCase().includes(ql))
          .slice(0, 12)
          .map((o) => ({
            entityType: 'operator',
            entityId: o.charId,
            nameZh: o.nameZh,
            subtitle: `${o.rarity || 6}★ ${PROF_ZH[o.profession] || o.profession}`,
          }));
      }

      if (!rows.length) {
        dd.innerHTML = '<div class="empty-hint">未找到匹配干员，试试 EW、叔叔、酒神、缇缇</div>';
      } else {
        dd.innerHTML = rows.map((r) => {
          const meta = getOpMeta(r.entityId);
          return `
            <div class="search-item" data-char-id="${esc(r.entityId)}">
              ${renderAvatarHtml(r.entityId, { size: 32, nameZh: r.nameZh || meta.nameZh, profession: meta.profession, rarity: meta.rarity, showRarity: true })}
              <div class="search-item-info">
                <div class="search-item-top">
                  <span class="search-item-name">${esc(r.nameZh || meta.nameZh)}</span>
                  ${r.matchedAlias ? `<span class="search-alias-tag">${esc(r.matchedAlias)}</span>` : ''}
                </div>
                <span class="search-item-sub">${esc(r.subtitle || `${meta.rarity}★ ${PROF_ZH[meta.profession] || meta.profession}`)}</span>
              </div>
            </div>
          `;
        }).join('');
        hydrateIconImages(dd);
        dd.querySelectorAll('.search-item').forEach((item) => {
          item.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const cid = item.dataset.charId;
            dd.classList.add('hidden');
            input.value = '';
            addOperatorToSquad(cid);
          });
        });
      }
      dd.classList.remove('hidden');
    };

    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(doSearch, 85); });
    input.addEventListener('focus', () => { if (input.value.trim()) doSearch(); });
    input.addEventListener('blur', () => { setTimeout(() => dd.classList.add('hidden'), 160); });
  }

  // ==================== Map Floating Quick-Action Popover ====================
  function closeMapPopover() {
    S.popoverUnitId = null;
    const pop = $('map-op-popover');
    if (pop) pop.classList.add('hidden');
  }

  function findNearestActionForUnit(unitId, frame) {
    const acts = (S.playbook && S.playbook.actions || []).filter((a) => a.unitId === unitId);
    if (!acts.length) return null;
    const tl = (S.simResult && S.simResult.compiledTimeline) || [];
    const fMap = new Map();
    for (const ev of tl) if (ev.actionId && !fMap.has(ev.actionId)) fMap.set(ev.actionId, ev.frame);
    let best = acts[0];
    let bestDist = Infinity;
    for (const a of acts) {
      const af = fMap.has(a.id) ? fMap.get(a.id) : (a.intent && a.intent.frame != null ? a.intent.frame : 0);
      const d = Math.abs(af - frame);
      if (d < bestDist) { bestDist = d; best = a; }
    }
    return best;
  }

  function refreshMapPopoverContent(unitId) {
    const op = playbookOps().find((o) => o.unitId === unitId);
    if (!op) { closeMapPopover(); return; }
    const meta = getOpMeta(unitId);
    $('pop-op-avatar').innerHTML = renderAvatarHtml(meta.charId, { size: 28, nameZh: meta.nameZh, profession: meta.profession, rarity: meta.rarity, showRarity: true });
    $('pop-op-name').textContent = `${meta.nameZh} · S${meta.skillIndex}`;
    $('pop-op-tile').textContent = Array.isArray(op.tile) ? `(${op.tile[0]}, ${op.tile[1]}) · F${Math.round(S.playheadFrame)}` : '未落子';
    $('pop-skill-icon-slot').innerHTML = renderSkillIconHtml(meta.skillId, { size: 18, skillIndex: meta.skillIndex });

    const near = findNearestActionForUnit(unitId, S.playheadFrame);
    const pauseBtn = $('btn-pop-pause');
    if (pauseBtn) {
      const armed = Boolean(near && near.autoPause);
      pauseBtn.classList.toggle('armed', armed);
      pauseBtn.textContent = armed ? '⏸ 已停帧' : '⏸ 停帧';
    }
    const dir = String(op.direction || S.mapDirection || 'RIGHT').toUpperCase();
    document.querySelectorAll('.pop-dir-btn').forEach((b) => b.classList.toggle('active', b.dataset.dir === dir));
    hydrateIconImages($('map-op-popover'));
  }

  function openMapPopover(unitId, screenRect) {
    const pop = $('map-op-popover');
    const wrap = $('tactical-map-wrap');
    if (!pop || !wrap || !screenRect) return;
    S.popoverUnitId = unitId;
    refreshMapPopoverContent(unitId);
    pop.classList.remove('hidden');

    const ww = wrap.clientWidth;
    const wh = wrap.clientHeight;
    const pw = pop.offsetWidth || 226;
    const ph = pop.offsetHeight || 112;

    let left = screenRect.x + screenRect.w + 10;
    if (left + pw > ww - 10) left = screenRect.x - pw - 10;
    left = Math.max(10, Math.min(ww - pw - 10, left));

    let top = screenRect.cy - ph / 2;
    top = Math.max(38, Math.min(wh - ph - 42, top));

    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function bindMapPopover() {
    $('btn-pop-close').addEventListener('click', closeMapPopover);

    $('btn-pop-info').addEventListener('click', async () => {
      if (!S.popoverUnitId) return;
      const uid = S.popoverUnitId;
      closeMapPopover();
      await selectOperator(uid, true);
    });

    $('btn-pop-skill').addEventListener('click', async () => {
      if (!S.popoverUnitId || !S.playbook) return;
      pushUndoSnapshot('添加开技节点');
      const uid = S.popoverUnitId;
      const op = playbookOps().find((o) => o.unitId === uid);
      const sIdx = (op && ((op.build && op.build.skillIndex) || op.skillIndex)) || 1;
      const f = Math.round(S.playheadFrame);
      const actions = (S.playbook.actions = S.playbook.actions || []);
      const newId = `sk_${Date.now().toString(36).slice(-4)}`;
      actions.push({
        id: newId,
        unitId: uid,
        action: 'skill',
        skillIndex: sIdx,
        intent: { kind: 'READY_ON_SP', notBefore: f },
        autoPause: true,
      });
      S.selectedActionId = newId;
      closeMapPopover();
      await runSimulation();
      renderActionListMini();
      toast(`已添加 ${opDisplayName(uid)} ${sIdx}技节点（不早于 ${f}帧）`, 'ok');
    });

    $('btn-pop-retreat').addEventListener('click', async () => {
      if (!S.popoverUnitId || !S.playbook) return;
      pushUndoSnapshot('添加撤退节点');
      const uid = S.popoverUnitId;
      const f = Math.round(S.playheadFrame);
      const actions = (S.playbook.actions = S.playbook.actions || []);
      const newId = `ret_${Date.now().toString(36).slice(-4)}`;
      actions.push({
        id: newId,
        unitId: uid,
        action: 'retreat',
        intent: { kind: 'FIXED_FRAME', frame: f },
        autoPause: false,
      });
      S.selectedActionId = newId;
      closeMapPopover();
      await runSimulation();
      renderActionListMini();
      toast(`已添加 ${opDisplayName(uid)} 撤退节点 @${f}帧`, 'ok');
    });

    $('btn-pop-pause').addEventListener('click', async () => {
      if (!S.popoverUnitId) return;
      const act = findNearestActionForUnit(S.popoverUnitId, S.playheadFrame);
      if (!act) {
        toast('该干员暂无动作节点，先拖上地图或点击开技', 'warn');
        return;
      }
      pushUndoSnapshot('切换停帧点');
      act.autoPause = !act.autoPause;
      refreshMapPopoverContent(S.popoverUnitId);
      renderActionListMini();
      if (S.timelineCanvas) S.timelineCanvas.dirty = true;
      toast(`${opDisplayName(S.popoverUnitId)} ${ACTION_ZH[act.action] || act.action}：${act.autoPause ? '已开启自动停帧' : '已取消停帧'}`, 'ok');
    });

    document.querySelectorAll('.pop-dir-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!S.popoverUnitId) return;
        pushUndoSnapshot('调整朝向');
        const dir = btn.dataset.dir;
        const op = playbookOps().find((o) => o.unitId === S.popoverUnitId);
        if (op) op.direction = dir;
        S.mapDirection = dir;
        refreshMapPopoverContent(S.popoverUnitId);
        await renderCockpitMap();
      });
    });
  }

  // ==================== Undo / Redo, One-Click Stability Check & CN Text Axis Copy ====================
  function updateUndoBtnState() {
    const btn = $('btn-undo-pb');
    if (btn) btn.disabled = !S.undoStack.length;
  }

  function pushUndoSnapshot(label) {
    if (!S.playbook) return;
    S.undoStack.push({ label: label || '编辑', snapshot: deepClone(S.playbook) });
    if (S.undoStack.length > 30) S.undoStack.shift();
    S.redoStack.length = 0;
    updateUndoBtnState();
  }

  async function undoPlaybook() {
    if (!S.undoStack.length || !S.playbook) { toast('没有可撤销的操作', 'warn'); return; }
    S.redoStack.push({ label: '重做', snapshot: deepClone(S.playbook) });
    const entry = S.undoStack.pop();
    S.playbook = entry.snapshot;
    updateUndoBtnState();
    renderSquadList();
    renderActionListMini();
    await renderCockpitMap();
    await runSimulation();
    if (S.selectedActionId) selectActionForEdit(S.selectedActionId);
    toast(`已撤销：${entry.label}`, 'ok');
  }

  async function redoPlaybook() {
    if (!S.redoStack.length || !S.playbook) { toast('没有可重做的操作', 'warn'); return; }
    S.undoStack.push({ label: '撤销重做', snapshot: deepClone(S.playbook) });
    const entry = S.redoStack.pop();
    S.playbook = entry.snapshot;
    updateUndoBtnState();
    renderSquadList();
    renderActionListMini();
    await renderCockpitMap();
    await runSimulation();
    if (S.selectedActionId) selectActionForEdit(S.selectedActionId);
    toast('已重做修改', 'ok');
  }

  async function runOneClickStabilityCheck() {
    if (!api || !S.playbook) { toast('桌面端未就绪，无法执行容错扫描', 'warn'); return; }
    const btn = $('btn-stability-check');
    if (btn) btn.textContent = '扫描中…';
    try {
      const rep = await api.sandboxCall('evaluatePlaybookStability', {
        includeSquadCoverage: false,
        maxProbedActions: 12,
      });
      S.stabilityReport = rep;
      renderDiagnostics();
      setRightPaneOpen(true, 'inspector', 'diag');
      if (rep && rep.passed) {
        const deadCnt = rep.frameSlack ? rep.frameSlack.deadWindow1f.length : 0;
        toast(`成轴率 ${rep.grade} 级（${rep.firstClearScore}分）· ${deadCnt ? `${deadCnt} 个1帧死窗` : '无1帧死窗'}`, deadCnt ? 'warn' : 'ok');
      } else {
        toast('当前轴未通过基准验真，请先修复违例后再测容错', 'err');
      }
    } catch (err) {
      toast(`容错体检失败：${err.message || err}`, 'err');
    } finally {
      if (btn) btn.textContent = '容错';
    }
  }

  async function copyCnTextAxis() {
    if (!S.playbook || !S.simResult) { toast('请先完成仿真后再复制文本轴', 'warn'); return; }
    const dirArrow = { UP: '↑', DOWN: '↓', LEFT: '←', RIGHT: '→' };
    const tl = (S.simResult.compiledTimeline || []).filter((e) => e.action === 'deploy' || e.action === 'skill' || e.action === 'retreat' || e.action === 'cancel_skill');
    const actMap = new Map(((S.playbook && S.playbook.actions) || []).map((a) => [a.id, a]));
    const dpAt = (frame) => {
      const curve = S.simResult.dpCurve || [];
      let val = (S.playbook.stage && S.playbook.stage.options && S.playbook.stage.options.initialCost) || 10;
      for (const p of curve) { if (p.frame <= frame) val = p.dp; else break; }
      return val;
    };
    const scoreTxt = $('telemetry-score') ? $('telemetry-score').textContent : '';
    const header = [
      `【${S.playbook.name || '未命名轴'}】${scoreTxt ? ` ${scoreTxt}` : ''}`,
      `编队：${playbookOps().map((o) => {
        const b = o.build || {};
        const sIdx = b.skillIndex || o.skillIndex || 1;
        return `${opDisplayName(o.unitId)}(潜${b.potential || 6}/${sIdx}技)`;
      }).join('、')}`,
      '---',
    ];
    const lines = tl.map((ev) => {
      const f = Math.round(Number(ev.frame || 0));
      const sec = (f / 30).toFixed(2);
      const mm = String(Math.floor(f / 1800)).padStart(2, '0');
      const ss = ((f % 1800) / 30).toFixed(2).padStart(5, '0');
      const op = playbookOps().find((o) => o.unitId === ev.unitId);
      const act = ev.actionId ? actMap.get(ev.actionId) : null;
      const sIdx = (act && act.skillIndex) || (op && ((op.build && op.build.skillIndex) || op.skillIndex)) || 1;
      const actStr = ev.action === 'skill' ? `${sIdx}技` : (ACTION_ZH[ev.action] || ev.action);
      const tile = (act && act.tile) || (op && op.tile);
      const posStr = ev.action === 'deploy' && Array.isArray(tile)
        ? ` [${tile[0]},${tile[1]}]${dirArrow[String((op && op.direction) || 'RIGHT').toUpperCase()] || ''}`
        : '';
      const pauseStr = act && act.autoPause ? ' ★停帧' : '';
      const cueStr = (act && act.cue) ? `（参照：${act.cue}）` : '';
      return `${mm}:${ss} (${f}帧/${sec}秒) [${dpAt(f)}费] ${opDisplayName(ev.unitId)} ${actStr}${posStr}${cueStr}${pauseStr}`;
    });
    const text = header.concat(lines).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制国服精简文字轴（共 ${lines.length} 动）到剪贴板`, 'ok');
    } catch (_) {
      toast('剪贴板写入受限，请改用「实战 → 导出」', 'warn');
    }
  }

  // ==================== Direct Timeline Horizontal Drag Authoring ====================
  async function handleTimelineActionDrag(actionId, newFrame, deltaFrames) {
    const a = (S.playbook && S.playbook.actions || []).find((x) => x.id === actionId);
    if (!a) return;
    pushUndoSnapshot(`拖动 ${opDisplayName(a.unitId)} 节点`);
    a.intent = a.intent || { kind: 'FIXED_FRAME', frame: newFrame };
    const k = a.intent.kind || 'FIXED_FRAME';
    if (k === 'FIXED_FRAME') {
      a.intent.frame = Math.max(0, Math.round(newFrame));
    } else if (k === 'CHAIN_AFTER_SPAN' || k === 'RETREAT_AFTER_SKILL') {
      a.intent.offsetFrames = Math.round((Number(a.intent.offsetFrames) || 0) + deltaFrames);
    } else {
      a.intent.notBefore = Math.max(0, Math.round(newFrame));
    }
    await runSimulation();
    renderActionListMini();
    if (S.selectedActionId === actionId) selectActionForEdit(actionId);
    toast(`已拖动 ${opDisplayName(a.unitId)} ${ACTION_ZH[a.action] || a.action} → ${Math.round(newFrame)}帧`, 'ok');
  }

  // ==================== Map Drop Handling (Squad Dock -> Map Tile) ====================
  function bindMapDragDrop() {
    const canvas = $('tactical-map-canvas');
    if (!canvas) return;

    canvas.addEventListener('dragover', (e) => {
      if (!S.draggingOp) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      const tile = S.tacticalMap ? S.tacticalMap.pixelToTile(e.clientX, e.clientY) : null;
      if (S.tacticalMap) {
        S.tacticalMap.setDragState({
          position: S.draggingOp.position,
          unitId: S.draggingOp.unitId,
          hoverTile: tile,
        });
      }
    });

    canvas.addEventListener('dragleave', (e) => {
      if (!S.draggingOp) return;
      if (S.tacticalMap) {
        S.tacticalMap.setDragState({
          position: S.draggingOp.position,
          unitId: S.draggingOp.unitId,
          hoverTile: null,
        });
      }
    });

    canvas.addEventListener('drop', async (e) => {
      if (!S.draggingOp) return;
      e.preventDefault();
      e.stopPropagation();
      const drag = S.draggingOp;
      S.draggingOp = null;
      if (S.tacticalMap) S.tacticalMap.setDragState(null);

      const tile = S.tacticalMap ? S.tacticalMap.pixelToTile(e.clientX, e.clientY) : null;
      if (!tile) return;

      const check = S.tacticalMap.isTileLegalForPosition(tile.col, tile.row, drag.position);
      if (!check.ok) {
        S.tacticalMap.triggerInvalidShake(tile.col, tile.row);
        toast(`落子拦截：${check.reason}`, 'err');
        return;
      }

      const op = playbookOps().find((o) => o.unitId === drag.unitId);
      if (!op) return;
      // Prevent stacking two operators on the exact same tile
      const occupant = playbookOps().find((o) => o.unitId !== op.unitId && Array.isArray(o.tile) && Number(o.tile[0]) === tile.col && Number(o.tile[1]) === tile.row);
      if (occupant) {
        S.tacticalMap.triggerInvalidShake(tile.col, tile.row);
        toast(`落子拦截：(${tile.col},${tile.row}) 已有「${opDisplayName(occupant.unitId)}」占格`, 'err');
        return;
      }

      pushUndoSnapshot(`调整 ${drag.nameZh} 站位`);
      op.tile = [tile.col, tile.row];
      if (!op.direction) op.direction = 'RIGHT';

      const actions = (S.playbook.actions = S.playbook.actions || []);
      const existingDeploys = actions.filter((a) => a.unitId === op.unitId && a.action === 'deploy');
      if (!existingDeploys.length) {
        const depId = `dep_${Date.now().toString(36).slice(-4)}`;
        actions.push({
          id: depId,
          unitId: op.unitId,
          action: 'deploy',
          tile: [tile.col, tile.row],
          intent: { kind: 'ASAP_ON_DP', notBefore: Math.round(S.playheadFrame) },
          autoPause: false,
        });
        S.selectedActionId = depId;
      } else {
        // Keep deploy action tile in sync with operator tile for HUD & exports
        for (const da of existingDeploys) da.tile = [tile.col, tile.row];
      }

      S.selectedUnitId = op.unitId;
      S.mapRangeOpId = op.charId || op.unitId;
      S.mapSelectedTile = { col: tile.col, row: tile.row };
      S.mapDirection = op.direction;
      renderSquadList();
      renderActionListMini();
      await runSimulation();
      toast(`已将 ${drag.nameZh} 部署于 (${tile.col}, ${tile.row})`, 'ok');
    });
  }

  // ==================== Draggable Horizontal Splitter (Map <-> Timeline) ====================
  function bindCockpitSplitter() {
    const splitter = $('cockpit-splitter');
    const center = $('cockpit-center');
    const mapPane = $('map-pane');
    const tlPane = $('timeline-pane');
    if (!splitter || !center || !mapPane || !tlPane) return;

    let dragging = false;
    splitter.addEventListener('pointerdown', (e) => {
      dragging = true;
      splitter.classList.add('dragging');
      splitter.setPointerCapture(e.pointerId);
    });
    splitter.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = center.getBoundingClientRect();
      const frac = Math.max(0.32, Math.min(0.74, (e.clientY - rect.top) / Math.max(200, rect.height)));
      mapPane.style.flex = `${Math.round(frac * 100)} 1 0`;
      tlPane.style.flex = `${Math.round((1 - frac) * 100)} 1 0`;
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      splitter.classList.remove('dragging');
    };
    splitter.addEventListener('pointerup', end);
    splitter.addEventListener('pointercancel', end);
  }

  // ==================== Right Pane: On-Demand Inspector (Operator / Action / Diagnostics) ====================
  function renderDiagnostics() {
    const el = $('diag-content');
    const r = S.simResult;
    if (!r) {
      el.innerHTML = '<div class="empty-hint">暂无仿真结果</div>';
      return;
    }
    const viols = r.violations || [];
    const gaps = r.controlGaps || [];
    const imm = r.immuneConflicts || [];
    const kills = (r.metrics && r.metrics.killMargins) || [];
    const order = r.deployOrder || [];

    const statusItems = [];
    if (r.passed) {
      statusItems.push(`<div class="diag-item ok"><strong>✓ 验真通过</strong> · ${Number(r.elapsedMs || 0).toFixed(2)}ms · 余费 ${r.metrics ? r.metrics.minDpMargin : '--'} 费</div>`);
    }
    for (const c of imm) {
      statusItems.push(`<div class="diag-item err"><strong>[免疫冲突 ${c.frame}帧]</strong> ${esc(c.detail || `${opDisplayName(c.unitId)} -> ${c.enemyId} (${c.immunity})`)}</div>`);
    }
    for (const v of viols) {
      statusItems.push(`<div class="diag-item ${v.severity === 'error' ? 'err' : 'warn'}"><strong>[${esc(v.type)} ${v.frame}帧]</strong> ${esc(v.detail || v.message || '')}</div>`);
    }

    const ctrlKillItems = [];
    if (gaps.length) {
      for (const g of gaps) {
        ctrlKillItems.push(`<div class="diag-item err"><strong>脱控 ${g.frames}帧</strong> · ${g.startFrame}→${g.endFrame}帧 (${esc(g.enemyId || g.label || '目标')})</div>`);
      }
    } else {
      ctrlKillItems.push('<div class="diag-item ok">压制控制链 0 帧缝隙</div>');
    }
    for (const km of kills) {
      const ok = km.killFrame != null && km.marginFrames >= 0;
      ctrlKillItems.push(`<div class="diag-item ${ok ? 'ok' : 'err'}"><strong>${esc(km.enemyId)}</strong> · ${ok ? `提前 ${km.marginFrames}帧 击杀 (${km.killFrame}帧)` : `超时未杀 · 残血 ${km.hpRemainingAtDeadline}`}</div>`);
    }

    const orderHtml = order.length
      ? `<div class="deploy-order-list">${order.map((d, i) => {
        const cid = d.charId || d.unitId;
        return `
          <div class="deploy-order-row">
            <span class="order-idx mono">#${i + 1}</span>
            ${renderAvatarHtml(cid, { size: 20, showRarity: false })}
            <span class="flex-1">${esc(opDisplayName(d.unitId || cid))}</span>
            <span class="mono muted-sm">${d.frame}帧 · -${d.cost}费</span>
          </div>
        `;
      }).join('')}</div>`
      : '<div class="muted-sm">暂无部署事件</div>';

    const stab = S.stabilityReport;
    const stabHtml = stab && stab.passed
      ? `<div class="drawer-section">
          <div class="drawer-sec-head">
            <span>首杀容错体检</span>
            <span class="mono" style="color:${stab.firstClearScore >= 75 ? '#6ee7b7' : '#fbbf24'}">${esc(stab.grade)}级 · ${stab.firstClearScore}分</span>
          </div>
          <div class="diag-item ${stab.frameSlack && stab.frameSlack.deadWindow1f.length ? 'err' : 'ok'}">${esc(stab.summaryZh || '')}</div>
          ${((stab.frameSlack && stab.frameSlack.nodes) || []).slice(0, 8).map((n) => `
            <div class="diag-item ${n.isDeadWindow1f ? 'err' : (n.isTight ? 'warn' : 'ok')}">
              <strong>${esc(opDisplayName(n.unitId))} ${esc(ACTION_ZH[n.action] || n.action)} (${n.baseFrame}帧)</strong> · 安全窗 ${n.slackFrames}帧（早-${n.earlierSafe}/晚+${n.laterSafe}）
            </div>
          `).join('')}
        </div>`
      : '';

    el.innerHTML = `
      ${stabHtml}
      <div class="drawer-section">
        <div class="drawer-sec-head"><span>验真与告警</span><span class="mono muted-sm">${viols.length + imm.length}</span></div>
        ${statusItems.join('')}
      </div>
      <div class="drawer-section">
        <div class="drawer-sec-head"><span>控制链与斩杀线</span><span class="mono muted-sm">${gaps.length} 缝 / ${kills.length} 目标</span></div>
        ${ctrlKillItems.join('')}
      </div>
      <div class="drawer-section" id="diag-deploy-order-sec">
        <div class="drawer-sec-head"><span>部署顺序 (仇恨参考)</span><span class="mono muted-sm">${order.length} 次</span></div>
        ${orderHtml}
      </div>
    `;
    hydrateIconImages(el);
  }

  function populateActionUnitSelect() {
    const sel = $('ae-unit');
    if (!sel) return;
    const ops = playbookOps();
    const prev = sel.value;
    sel.innerHTML = ops.map((o) => `<option value="${esc(o.unitId)}">${esc(opDisplayName(o.unitId))}</option>`).join('');
    if (prev && ops.some((o) => o.unitId === prev)) sel.value = prev;
  }

  function renderActionListMini() {
    const box = $('action-list-mini');
    const actions = (S.playbook && S.playbook.actions) || [];
    if (!actions.length) {
      box.innerHTML = '<div class="empty-hint">暂无意图节点，点击地图干员或「+ 节点」添加</div>';
      return;
    }
    const tl = (S.simResult && S.simResult.compiledTimeline) || [];
    const frameMap = new Map();
    for (const ev of tl) if (ev.actionId && !frameMap.has(ev.actionId)) frameMap.set(ev.actionId, ev.frame);

    box.innerHTML = actions.map((a) => {
      const f = frameMap.has(a.id) ? `F${frameMap.get(a.id)}` : (a.intent && a.intent.frame != null ? `F${a.intent.frame}` : '--');
      const active = a.id === S.selectedActionId;
      return `
        <div class="action-mini-row${active ? ' active' : ''}" data-aid="${esc(a.id)}">
          ${renderAvatarHtml(a.unitId, { size: 20, showRarity: false })}
          <span class="action-mini-main">${esc(opDisplayName(a.unitId))} · ${esc(ACTION_ZH[a.action] || a.action)}</span>
          ${a.autoPause ? '<span class="pause-dot" title="自动暂停点"></span>' : ''}
          <span class="action-mini-meta mono">${esc(INTENT_ZH[(a.intent && a.intent.kind) || 'FIXED_FRAME'] || '')} ${f}</span>
        </div>
      `;
    }).join('');
    hydrateIconImages(box);
    box.querySelectorAll('.action-mini-row').forEach((row) => {
      row.addEventListener('click', () => selectActionForEdit(row.dataset.aid));
    });
  }

  function updateActionDynamicFields(kind) {
    const showMap = {
      FIXED_FRAME: ['frame', 'cancelAfterFrames'],
      ASAP_ON_DP: ['notBefore'],
      READY_ON_SP: ['notBefore', 'cancelAfterFrames'],
      READY_ON_CHARGE_K: ['k', 'notBefore'],
      INTERCEPT_AT_TILE: ['enemyId', 'tile', 'leadFrames', 'notBefore'],
      CHAIN_AFTER_SPAN: ['afterActionId', 'span', 'offsetFrames'],
      RETREAT_AFTER_SKILL: ['afterActionId', 'offsetFrames'],
      RETREAT_AFTER_N_HITS: ['n'],
    };
    const visible = new Set(showMap[kind] || ['frame']);
    document.querySelectorAll('#ae-dynamic-fields [data-field]').forEach((el) => {
      el.classList.toggle('hidden', !visible.has(el.dataset.field));
    });
  }

  function selectActionForEdit(actionId) {
    const actions = (S.playbook && S.playbook.actions) || [];
    const a = actions.find((x) => x.id === actionId);
    S.selectedActionId = a ? a.id : null;
    if (S.timelineCanvas) S.timelineCanvas.setSelection(S.selectedActionId, a ? a.unitId : S.selectedUnitId);
    renderActionListMini();
    if (!a) return;

    populateActionUnitSelect();
    $('ae-unit').value = a.unitId || '';
    $('ae-action').value = a.action || 'deploy';
    const kind = (a.intent && a.intent.kind) || 'FIXED_FRAME';
    $('ae-intent-kind').value = kind;
    $('ae-autopause').checked = !!a.autoPause;
    $('ae-frame').value = a.intent && a.intent.frame != null ? a.intent.frame : 0;
    $('ae-not-before').value = a.intent && a.intent.notBefore != null ? a.intent.notBefore : '';
    $('ae-k').value = (a.intent && a.intent.k) || 1;
    $('ae-enemy').value = (a.intent && a.intent.enemyId) || '';
    $('ae-tile').value = a.intent && Array.isArray(a.intent.tile) ? a.intent.tile.join(',') : '';
    $('ae-lead').value = (a.intent && a.intent.leadFrames) || 0;
    $('ae-after-action').value = (a.intent && (a.intent.afterActionId || a.intent.after)) || '';
    $('ae-span').value = (a.intent && a.intent.span) || 'control';
    $('ae-offset').value = (a.intent && a.intent.offsetFrames) || 0;
    $('ae-hits-n').value = (a.intent && a.intent.n) || 3;
    $('ae-cancel-after').value = (a.params && a.params.cancelAfterFrames != null) ? a.params.cancelAfterFrames : '';
    const cueEl = $('ae-cue');
    if (cueEl) cueEl.value = a.cue || '';
    updateActionDynamicFields(kind);
    $('action-editor-heading').textContent = `${opDisplayName(a.unitId)} · ${ACTION_ZH[a.action] || a.action}`;
  }

  async function addNewActionNode() {
    const ops = playbookOps();
    if (!ops.length) { toast('请先在左侧添加干员再添加意图节点', 'warn'); return; }
    const unitId = S.selectedUnitId || ops[0].unitId;
    const actions = (S.playbook.actions = S.playbook.actions || []);
    const nextId = `A${actions.length + 1}_${Date.now().toString(36).slice(-3)}`;
    const alreadyDeployed = actions.some((x) => x.unitId === unitId && x.action === 'deploy');
    const newAct = alreadyDeployed
      ? { id: nextId, unitId, action: 'skill', skillIndex: ((ops.find((o) => o.unitId === unitId) || {}).skillIndex || 1), intent: { kind: 'READY_ON_SP', notBefore: Math.round(S.playheadFrame) }, autoPause: true }
      : { id: nextId, unitId, action: 'deploy', intent: { kind: 'ASAP_ON_DP' }, autoPause: false };
    pushUndoSnapshot('新增节点');
    actions.push(newAct);
    setRightPaneOpen(true, 'inspector', 'action');
    selectActionForEdit(nextId);
    await runSimulation();
    renderActionListMini();
    toast(`已添加意图节点 ${nextId}`, 'ok');
  }

  function bindActionEditor() {
    $('ae-intent-kind').addEventListener('change', (e) => updateActionDynamicFields(e.target.value));
    $('btn-add-action').addEventListener('click', addNewActionNode);
    $('btn-add-action-drawer').addEventListener('click', addNewActionNode);
    document.querySelectorAll('.ae-cue-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const cueEl = $('ae-cue');
        if (cueEl) cueEl.value = chip.dataset.cue || '';
      });
    });

    $('action-editor-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!S.selectedActionId) { toast('请先选中一个动作节点', 'warn'); return; }
      const a = (S.playbook.actions || []).find((x) => x.id === S.selectedActionId);
      if (!a) return;
      pushUndoSnapshot(`修改节点 ${a.id}`);
      a.unitId = $('ae-unit').value;
      a.action = $('ae-action').value;
      a.autoPause = $('ae-autopause').checked;
      const kind = $('ae-intent-kind').value;
      const intent = { kind };
      if (kind === 'FIXED_FRAME') intent.frame = Math.max(0, Number($('ae-frame').value || 0));
      if ($('ae-not-before').value !== '') intent.notBefore = Math.max(0, Number($('ae-not-before').value));
      if (kind === 'READY_ON_CHARGE_K') intent.k = Math.max(1, Number($('ae-k').value || 1));
      if (kind === 'INTERCEPT_AT_TILE') {
        intent.enemyId = $('ae-enemy').value.trim();
        const parts = $('ae-tile').value.split(/[,，\s]+/).map(Number).filter(Number.isFinite);
        if (parts.length >= 2) intent.tile = [parts[0], parts[1]];
        intent.leadFrames = Math.max(0, Number($('ae-lead').value || 0));
      }
      if (kind === 'CHAIN_AFTER_SPAN' || kind === 'RETREAT_AFTER_SKILL') {
        if ($('ae-after-action').value.trim()) intent.afterActionId = $('ae-after-action').value.trim();
        if (kind === 'CHAIN_AFTER_SPAN') intent.span = $('ae-span').value;
        intent.offsetFrames = Number($('ae-offset').value || 0);
      }
      if (kind === 'RETREAT_AFTER_N_HITS') intent.n = Math.max(1, Number($('ae-hits-n').value || 1));
      a.intent = intent;
      a.params = a.params || {};
      if ($('ae-cancel-after').value !== '') a.params.cancelAfterFrames = Math.max(0, Number($('ae-cancel-after').value));
      else delete a.params.cancelAfterFrames;
      const cueVal = $('ae-cue') ? $('ae-cue').value.trim() : '';
      if (cueVal) a.cue = cueVal;
      else delete a.cue;

      await runSimulation();
      renderActionListMini();
      toast(`已更新节点 ${a.id} 并重算`, 'ok');
    });

    $('btn-delete-action').addEventListener('click', async () => {
      if (!S.selectedActionId) return;
      pushUndoSnapshot('删除节点');
      S.playbook.actions = (S.playbook.actions || []).filter((x) => x.id !== S.selectedActionId);
      S.selectedActionId = (S.playbook.actions[0] && S.playbook.actions[0].id) || null;
      await runSimulation();
      renderActionListMini();
      if (S.selectedActionId) selectActionForEdit(S.selectedActionId);
      toast('已删除节点', 'warn');
    });
  }

  async function renderOperatorInspector(unitId) {
    const box = $('operator-inspector-content');
    const op = playbookOps().find((o) => o.unitId === unitId);
    if (!op) {
      box.innerHTML = '<div class="empty-hint">点击左侧干员或地图干员弹出条 ⓘ 查看面板、技能参数、预设卡与机制详情。</div>';
      return;
    }
    const meta = getOpMeta(op.unitId);
    const bundle = await ensureOperatorBundle(meta.charId);
    const st = S.resolvedStats.get(op.unitId) || op.stats || {};
    const skills = (bundle && bundle.skills) || [];
    const sIdx = meta.skillIndex || 1;
    const curSkill = skills.find((s) => (s.skillIndex || s.skill_index) === sIdx) || skills[sIdx - 1] || null;

    let hiddenKeys = st.hiddenBlackboardKeys || [];
    if (!hiddenKeys.length && curSkill) {
      const rawH = curSkill.hiddenBlackboardKeys || curSkill.hidden_blackboard_keys_json;
      if (Array.isArray(rawH)) hiddenKeys = rawH.map((h) => (typeof h === 'string' ? h : h.key)).filter(Boolean);
    }
    const skillBb = st.skillBlackboard || {};
    const bbTagsHtml = Object.entries(skillBb).slice(0, 16).map(([k, v]) => {
      const isHidden = hiddenKeys.includes(k);
      const labelZh = translateBbKey(k);
      const valTxt = k === 'range_radius' ? `${v}格` : String(v);
      return `<span class="bb-chip mono${isHidden ? ' hidden-key' : ''}" title="${isHidden ? '官方文案未标注的隐藏机制参数' : '技能数值参数'}（${esc(k)}）">${esc(labelZh)}=${esc(valTxt)}</span>`;
    }).join('') || '<span class="muted-sm">无额外技能参数</span>';

    const preset = (bundle && bundle.preset) || S.presets.find((p) => p.charId === meta.charId) || null;
    const combat = (preset && preset.combat) || {};
    const pSkill = preset && preset.skills ? (preset.skills[sIdx] || preset.skills[preset.defaultSkillIndex]) : null;

    const mechs = (bundle && bundle.mechanics) || [];
    const visibleMechs = [];
    const hiddenParamNotes = [];
    for (const m of mechs) {
      const kind = m.mechanicKind || m.mechanic_kind || '';
      const rawTxt = stripAkMarkup(m.summaryZh || m.summary_zh || m.content || '');
      if (kind === 'blackboard_hidden' || rawTxt.includes('隐藏 Blackboard 参数')) {
        const km = /参数[「"]([^」"]+)[」"]/.exec(rawTxt);
        const paramKey = km ? km[1] : '';
        if (paramKey) {
          const val = skillBb[paramKey];
          const zhName = translateBbKey(paramKey);
          const valStr = val != null ? (paramKey === 'range_radius' ? ` ${val}格` : ` = ${val}`) : '';
          hiddenParamNotes.push(`隐藏参数 · ${zhName}${valStr}`);
        }
      } else if (rawTxt) {
        visibleMechs.push({ text: rawTxt, url: m.sourceUrl || m.source_url || '' });
      }
    }
    const mechCards = [
      ...visibleMechs.slice(0, 6).map((m) => {
        const link = m.url && m.url.startsWith('https://prts.wiki/')
          ? `<a class="mech-link" data-ext-url="${esc(m.url)}" title="PRTS Wiki (CC BY-NC-SA 4.0)">百科来源</a>`
          : '';
        return `<div class="mech-card">${esc(m.text)}${link}</div>`;
      }),
      ...hiddenParamNotes.slice(0, 6).map((txt) => `<div class="mech-card muted-sm">${esc(txt)}</div>`),
    ];
    const mechHtml = mechCards.length ? mechCards.join('') : '<div class="muted-sm">暂无额外机制条目</div>';

    const atk = st.atk != null ? Math.round(st.atk) : '--';
    const def = st.def != null ? Math.round(st.def) : '--';
    const aspd = st.attackSpeed != null ? Math.round(st.attackSpeed) : 100;
    const rdp = st.respawnTime != null ? `${Math.round(st.respawnTime)}秒` : '--';

    box.innerHTML = `
      <div class="drawer-section">
        <div class="op-hero">
          ${renderAvatarWithSkillHtml(meta.charId, { size: 56, skillSize: 22, nameZh: meta.nameZh, profession: meta.profession, rarity: meta.rarity, skillId: meta.skillId, skillIndex: sIdx, showRarity: true })}
          <div class="op-hero-meta">
            <div class="op-hero-name">${esc(meta.nameZh)}</div>
            <div class="op-hero-sub">${meta.rarity}★ ${esc(PROF_ZH[meta.profession] || meta.profession)} · ${sIdx}技${curSkill && curSkill.nameZh ? ` ${esc(curSkill.nameZh)}` : ''}</div>
            <div class="op-hero-sub mono">${st.cost != null ? st.cost : '--'}费 · 潜${(op.build && op.build.potential) || 6} · ${(op.build && op.build.level) || 90}级</div>
          </div>
        </div>
        <div class="stat-grid-4">
          <div class="stat-cell"><span class="stat-k">攻击</span><span class="stat-v mono">${atk}</span></div>
          <div class="stat-cell"><span class="stat-k">防御</span><span class="stat-v mono">${def}</span></div>
          <div class="stat-cell"><span class="stat-k">攻速</span><span class="stat-v mono">${aspd}</span></div>
          <div class="stat-cell"><span class="stat-k">再部署</span><span class="stat-v mono">${rdp}</span></div>
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-sec-head">
          <span>预设参数卡</span>
          <span class="mono muted-sm">${preset ? '已定制' : '通用'}</span>
        </div>
        <form id="preset-edit-form" class="drawer-form">
          <div class="field-grid-3">
            <label class="field">
              <span>抬手帧</span>
              <input id="pe-windup" type="number" min="0" max="60" class="field-ctrl mono" value="${num(op.windupFrames != null ? op.windupFrames : combat.windupFrames, 10)}" />
            </label>
            <label class="field">
              <span>基准攻速</span>
              <input id="pe-aspd" type="number" min="20" max="600" class="field-ctrl mono" value="${num(op.baselineAspd != null ? op.baselineAspd : combat.baselineAspd, 100)}" />
            </label>
            <label class="field">
              <span>射程</span>
              <input id="pe-range" type="number" min="0" max="10" step="0.5" class="field-ctrl mono" value="${num(op.rangeTiles != null ? op.rangeTiles : combat.rangeTiles, 3)}" />
            </label>
          </div>
          <div class="field-grid-3">
            <label class="field">
              <span>初动技力</span>
              <input id="pe-sp-init" type="number" min="0" class="field-ctrl mono" value="${num(pSkill ? pSkill.spInit : st.spInit, 0)}" />
            </label>
            <label class="field">
              <span>消耗技力</span>
              <input id="pe-sp-cost" type="number" min="0" class="field-ctrl mono" value="${num(pSkill ? pSkill.spCost : st.spCost, 30)}" />
            </label>
            <label class="field">
              <span>持续(秒)</span>
              <input id="pe-dur" type="number" step="0.5" class="field-ctrl mono" value="${num(pSkill ? pSkill.durationSec : st.durationSec, 20)}" />
            </label>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">保存预设覆写并重算</button>
        </form>
      </div>

      <div class="drawer-section">
        <div class="drawer-sec-head">
          <span>${sIdx}技能数值参数</span>
          <span class="mono muted-sm">${hiddenKeys.length} 项隐藏</span>
        </div>
        <div class="bb-list">${bbTagsHtml}</div>
      </div>

      <div class="drawer-section">
        <div class="drawer-sec-head">
          <span>中文仿真效果原语</span>
          <span class="mono muted-sm">${((bundle && bundle.primitives) || []).length} 条</span>
        </div>
        <div class="prim-list">
          ${(() => {
            const prims = (bundle && Array.isArray(bundle.primitives)) ? bundle.primitives : [];
            const activeModId = (op.build && op.build.moduleLevel > 0 && op.build.moduleId) ? String(op.build.moduleId) : null;
            const shown = prims.filter((p) => p.scope !== 'skill' || Number(p.skillIndex) === sIdx).slice(0, 10);
            if (!shown.length) return '<div class="muted-sm">暂无结构化仿真原语，可在下方手工补充核验。</div>';
            const srcZh = { rule: '规则', llm_draft: 'AI草案', verified: '已核验' };
            const scopeZh = { skill: `${sIdx}技`, talent: '天赋', module: '模组' };
            return shown.map((p) => {
              const isUnequippedMod = p.scope === 'module' && (!activeModId || p.scopeId !== activeModId);
              return `
              <div class="mech-card" style="${isUnequippedMod ? 'opacity:0.52' : ''}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:2px">
                  <strong style="color:${isUnequippedMod ? '#94a3b8' : '#7dd3fc'}">${esc(p.primitiveZh || p.primitive)}</strong>
                  <span class="mono muted-sm">${esc(scopeZh[p.scope] || p.scope)}${isUnequippedMod ? '(未装备)' : ''} · ${esc(srcZh[p.source] || '规则')}${p.rngRisk ? ' · ⚠随机' : ''}</span>
                </div>
                <div>${esc(p.labelZh || p.summaryZh || '')}</div>
                ${(p.bbKeys && p.bbKeys.length) ? `<div class="muted-sm mono" style="margin-top:2px;font-size:10px">官表溯源：${esc(p.bbKeys.map(translateBbKey).join('、'))}</div>` : ''}
              </div>
            `;
            }).join('');
          })()}
        </div>
        <details style="margin-top:6px">
          <summary class="muted-sm" style="cursor:pointer;user-select:none">+ 手工覆写 / 新增中文原语</summary>
          <form id="prim-override-form" class="drawer-form" style="margin-top:6px">
            <div class="field-grid-2">
              <label class="field">
                <span>原语类型</span>
                <select id="po-prim" class="field-ctrl">
                  <option value="削弱增伤">削弱增伤（减防/减抗/脆弱）</option>
                  <option value="控场窗口">控场窗口（晕/睡/束缚/停顿）</option>
                  <option value="爆发打击">爆发打击（倍率/真伤）</option>
                  <option value="产费">产费（立即/持续回费）</option>
                  <option value="元素损伤">元素损伤（凋亡/灼燃/神经）</option>
                  <option value="技力充能">技力充能（技力拐）</option>
                  <option value="免死庇护">免死庇护（锁血/减伤）</option>
                  <option value="力度位移">力度位移（推拉）</option>
                  <option value="位移传送">位移传送（拉回/传送）</option>
                  <option value="治疗护盾">治疗护盾</option>
                  <option value="光环增益">光环增益</option>
                  <option value="再部署修正">再部署修正/撤退返费</option>
                  <option value="弹药制结算">弹药制结算</option>
                  <option value="反隐视野">反隐视野</option>
                  <option value="召唤物协同">召唤物协同</option>
                  <option value="特殊机制备注">特殊机制备注</option>
                </select>
              </label>
              <label class="field">
                <span>触发时机</span>
                <select id="po-on" class="field-ctrl">
                  <option value="activate">开技时</option>
                  <option value="hit">攻击命中时</option>
                  <option value="passive">常驻/被动</option>
                </select>
              </label>
            </div>
            <label class="field">
              <span>中文说明</span>
              <input id="po-label" type="text" class="field-ctrl" placeholder="例如：减法抗 -20 / 脆弱 +30%" />
            </label>
            <label class="field">
              <span>参数 JSON（可选）</span>
              <input id="po-params" type="text" class="field-ctrl mono" placeholder='如 {"resShredFlat":20,"fragile":0.3,"durationSec":6}' />
            </label>
            <button type="submit" class="btn btn-sm">保存核验原语并重算</button>
          </form>
        </details>
      </div>

      <div class="drawer-section">
        <div class="drawer-sec-head">
          <span>机制与隐藏参数</span>
          <span class="mono muted-sm">${mechCards.length} 条</span>
        </div>
        ${mechHtml}
      </div>
    `;
    hydrateIconImages(box);

    const primForm = $('prim-override-form');
    if (primForm && api && api.saveOperatorPrimitivesOverride) {
      primForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        let paramsObj = {};
        const rawP = $('po-params').value.trim();
        if (rawP) {
          try { paramsObj = JSON.parse(rawP); } catch (err) { toast(`原语参数格式错误：${err.message}`, 'err'); return; }
        }
        const primZh = $('po-prim').value;
        const labelZh = $('po-label').value.trim() || primZh;
        try {
          const saved = await api.saveOperatorPrimitivesOverride({
            charId: meta.charId,
            primitiveEntry: {
              scope: 'skill',
              scopeId: (curSkill && curSkill.skillId) || `skill_${sIdx}`,
              skillIndex: sIdx,
              primitiveZh: primZh,
              labelZh,
              summaryZh: labelZh,
              on: $('po-on').value,
              params: paramsObj,
            },
          });
          if (bundle && saved && Array.isArray(saved.primitives)) bundle.primitives = saved.primitives;
          await renderOperatorInspector(unitId);
          await runSimulation();
          toast(`已保存「${meta.nameZh}」核验原语并重算`, 'ok');
        } catch (err) {
          toast(`保存原语失败：${err.message || err}`, 'err');
        }
      });
    }

    box.querySelectorAll('[data-ext-url]').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        if (api) api.openExternalUrl(a.dataset.extUrl);
      });
    });

    const pForm = $('preset-edit-form');
    if (pForm) {
      pForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        op.windupFrames = Math.max(0, Number($('pe-windup').value || 0));
        op.baselineAspd = Math.max(20, Number($('pe-aspd').value || 100));
        op.rangeTiles = Math.max(0, Number($('pe-range').value || 1));
        if (preset && api) {
          const updated = deepClone(preset);
          updated.combat = Object.assign({}, updated.combat, {
            windupFrames: op.windupFrames,
            baselineAspd: op.baselineAspd,
            rangeTiles: op.rangeTiles,
          });
          if (updated.skills && updated.skills[sIdx]) {
            updated.skills[sIdx].spInit = Number($('pe-sp-init').value || 0);
            updated.skills[sIdx].spCost = Number($('pe-sp-cost').value || 0);
            updated.skills[sIdx].durationSec = Number($('pe-dur').value || 0);
          }
          try {
            const res = await api.savePresetOverride(updated);
            if (res && Array.isArray(res.presets)) S.presets = res.presets;
            if (bundle) bundle.preset = updated;
          } catch (err) {
            toast(`保存预设覆写失败：${err.message || err}`, 'err');
            return;
          }
        }
        await runSimulation();
        toast(`已保存 ${meta.nameZh} 参数卡覆写`, 'ok');
      });
    }
  }

  // ==================== Right Pane: Short-Badge Crisis Runes & Stage Enemy Strip ====================
  function getActiveSeasonRunes() {
    const out = [];
    const season = S.crisisSeasons.find((s) => s.seasonId === S.activeSeasonId);
    const activeStageId = S.stageBundle && S.stageBundle.stage ? S.stageBundle.stage.stageId : null;
    let list = [];
    if (season && activeStageId && season.runesByStage && Array.isArray(season.runesByStage[activeStageId]) && season.runesByStage[activeStageId].length) {
      list = season.runesByStage[activeStageId];
    } else if (season && Array.isArray(season.runes) && season.runes.length) {
      list = season.runes;
    } else if (S.stageBundle && Array.isArray(S.stageBundle.crisisRunes)) {
      list = S.stageBundle.crisisRunes;
    }
    for (const r of list) {
      const packed = r.packedRune || r.packed_rune || (typeof r.packed_rune_json === 'string' ? safeJson(r.packed_rune_json, {}) : {});
      const inner = packed.packedRune || packed;
      const subRunes = Array.isArray(r.runes) && r.runes.length ? r.runes : (Array.isArray(inner.runes) ? inner.runes : null);
      const id = String(r.runeId || r.rune_id || inner.id || r.key || r.rune_key);
      const key = r.key || r.runeKey || r.rune_key || inner.key || (subRunes && subRunes[0] && subRunes[0].key) || 'custom_rune';
      const score = num(r.score != null ? r.score : (inner.points != null ? inner.points : packed.score), 0);
      const mutex = r.mutexGroupKey || r.mutex_group_key || packed.exclusiveGroupId || inner.mutexGroupKey || null;
      const desc = r.descriptionPlain || stripAkMarkup(r.description || inner.description || packed.description || key);
      out.push({
        runeId: id,
        shortId: r.shortId || null,
        key,
        score,
        mutexGroupKey: mutex ? String(mutex) : null,
        description: desc,
        packedRune: inner && Array.isArray(inner.runes) ? inner : (subRunes ? { runes: subRunes } : null),
        blackboard: r.blackboard || (subRunes && subRunes[0] && subRunes[0].blackboard) || [],
        raw: r,
      });
    }
    const merged = out.concat(S.manualRunes);
    merged.sort((a, b) => (b.score - a.score) || a.runeId.localeCompare(b.runeId));
    return merged;
  }

  function getSelectedRunesExpanded() {
    const all = getActiveSeasonRunes();
    const chosen = all.filter((r) => S.activeRuneIds.has(r.runeId));
    const flat = [];
    let score = 0;
    for (const r of chosen) {
      score += Number(r.score || 0);
      if (r.packedRune && Array.isArray(r.packedRune.runes)) {
        for (const sub of r.packedRune.runes) if (sub) flat.push(sub);
      } else {
        flat.push({ key: r.key, blackboard: r.blackboard || [], score: r.score });
      }
    }
    // Add Crisis v2 bag completion bonus (e.g. 恶敌+10 / 衰退+10 / 缺失+10...) when every mutex slot/free rune in a bag is selected
    const bagGroups = new Map();
    for (const r of all) {
      const bName = r.raw && r.raw.bagName;
      const bBonus = Number((r.raw && r.raw.bagBonus) || 0);
      if (!bName || bBonus <= 0) continue;
      if (!bagGroups.has(bName)) bagGroups.set(bName, { bonus: bBonus, free: [], mutex: new Map() });
      const g = bagGroups.get(bName);
      if (r.mutexGroupKey) {
        if (!g.mutex.has(r.mutexGroupKey)) g.mutex.set(r.mutexGroupKey, []);
        g.mutex.get(r.mutexGroupKey).push(r.runeId);
      } else {
        g.free.push(r.runeId);
      }
    }
    let bagBonusTotal = 0;
    for (const g of bagGroups.values()) {
      const freeOk = g.free.every((id) => S.activeRuneIds.has(id));
      let mutexOk = true;
      for (const ids of g.mutex.values()) {
        if (!ids.some((id) => S.activeRuneIds.has(id))) { mutexOk = false; break; }
      }
      if (freeOk && mutexOk && (g.free.length > 0 || g.mutex.size > 0)) {
        bagBonusTotal += g.bonus;
      }
    }
    score += bagBonusTotal;
    return { chosen, flat, score, bagBonusTotal };
  }

  function syncActiveRunesToPlaybook() {
    const { flat, score } = getSelectedRunesExpanded();
    if (S.playbook) {
      S.playbook.stage = S.playbook.stage || {};
      S.playbook.stage.runes = flat;
    }
    const scEl = $('crisis-total-score');
    if (scEl) scEl.textContent = `${score}分`;
    const tScore = $('telemetry-score');
    if (tScore) tScore.textContent = `词条 ${score}分`;
    return { flat, score };
  }

  function computeForbiddenTiles(mapData) {
    const tiles = [];
    const seen = new Set();
    const h = (mapData && Number(mapData.height)) || 12;
    const w = (mapData && Number(mapData.width)) || 16;
    const pushTile = (c, r) => {
      const k = `${c},${r}`;
      if (!seen.has(k)) { seen.add(k); tiles.push([c, r]); }
    };
    if (S.playbook && S.playbook.stage && Array.isArray(S.playbook.stage.forbiddenTiles)) {
      for (const t of S.playbook.stage.forbiddenTiles) if (Array.isArray(t)) pushTile(Number(t[0]), Number(t[1]));
    }
    const { flat } = getSelectedRunesExpanded();
    for (const r of flat) {
      if (!r || r.key !== 'global_forbid_location') continue;
      const bbs = Array.isArray(r.blackboard) ? r.blackboard : Object.entries(r.blackboard || {}).map(([key, v]) => ({ key, value: typeof v === 'number' ? v : 0, valueStr: typeof v === 'string' ? v : null }));
      const xs = bbs.find((e) => e.key === 'x' || e.key === 'col');
      const ys = bbs.find((e) => e.key === 'y' || e.key === 'row');
      if (xs && ys) pushTile(Number(xs.value), Number(ys.value));
      for (const e of bbs) {
        if (!e.valueStr) continue;
        const re = /(-?\d+)\s*[,_:]\s*(-?\d+)/g;
        let m;
        while ((m = re.exec(e.valueStr))) {
          const a = Number(m[1]);
          const b = Number(m[2]);
          if (a >= 0 && a < h && b >= 0 && b < w) pushTile(b, a);
          else pushTile(a, b);
        }
      }
    }
    return tiles;
  }

  function renderCrisisRuneList() {
    const listEl = $('crisis-rune-list');
    const runes = getActiveSeasonRunes();
    if (!runes.length) {
      listEl.innerHTML = '<div class="empty-hint" style="grid-column:1/-1">当前赛季无词条，可切换赛季或点击「+手工」录入。</div>';
      syncActiveRunesToPlaybook();
      return;
    }

    listEl.innerHTML = runes.map((r) => {
      const active = S.activeRuneIds.has(r.runeId);
      const badge = compressRuneToBadge(r);
      const icoSvg = RUNE_CAT_SVGS[badge.cat] || RUNE_CAT_SVGS.enemy;
      return `
        <button type="button" class="rune-badge cat-${esc(badge.cat)}${active ? ' active' : ''}" data-rune-id="${esc(r.runeId)}">
          ${icoSvg}
          <span class="rune-short">${esc(badge.label)}</span>
          <span class="rune-pip">+${r.score}</span>
          ${r.mutexGroupKey ? '<span class="rune-mutex-dot" aria-hidden="true"></span>' : ''}
        </button>
      `;
    }).join('');

    const byId = new Map(runes.map((r) => [r.runeId, r]));
    listEl.querySelectorAll('.rune-badge').forEach((btn) => {
      const r = byId.get(btn.dataset.runeId);
      if (!r) return;

      btn.addEventListener('mouseenter', () => {
        const badge = compressRuneToBadge(r);
        const bagLabel = r.raw && r.raw.bagName ? `${r.raw.bagName}${r.raw.bagBonus ? ` (+${r.raw.bagBonus})` : ''}` : '';
        showFloatingTooltip(btn, `
          <div class="ft-head">
            <span>${esc((r.raw && r.raw.title) || badge.label)}</span>
            <span class="ft-pill amber mono">+${r.score} 分</span>
          </div>
          <div class="ft-desc">${esc(r.description)}</div>
          <div class="ft-meta mono">
            <span class="ft-pill">${esc(bagLabel || translateRuneKeyZh(r.key))}</span>
            ${r.mutexGroupKey ? '<span class="ft-pill violet">同组互斥</span>' : ''}
          </div>
        `);
      });
      btn.addEventListener('mouseleave', hideFloatingTooltip);

      btn.addEventListener('click', async () => {
        const rid = r.runeId;
        if (S.activeRuneIds.has(rid)) {
          S.activeRuneIds.delete(rid);
        } else {
          if (r.mutexGroupKey) {
            for (const other of runes) {
              if (other.runeId !== rid && other.mutexGroupKey === r.mutexGroupKey) {
                S.activeRuneIds.delete(other.runeId);
              }
            }
          }
          S.activeRuneIds.add(rid);
        }
        hideFloatingTooltip();
        renderCrisisRuneList();
        renderEffectiveEnemiesList();
        await renderCockpitMap();
        await runSimulation();
      });
    });

    syncActiveRunesToPlaybook();
  }

  function computeEffectiveEnemyStats(enemy, activeFlatRunes) {
    const rawLv = enemy.levelsStats || enemy.levels_stats || (typeof enemy.levels_stats_json === 'string' ? safeJson(enemy.levels_stats_json, []) : []);
    const lv0 = rawLv[0] || {};
    const rawBase = Object.assign({}, enemy.baseAttributes || lv0.attributes || enemy.attributes || {});
    const base = Object.assign({}, enemy.attributes || rawBase);
    const baseRangeRadius = Math.max(0, Number(lv0.rangeRadius != null ? lv0.rangeRadius : (enemy.rangeRadius || 0)) || 0);
    const applyWay = String(lv0.applyWay || (enemy.combatMeta && enemy.combatMeta.applyWay) || enemy.applyWay || '').toUpperCase();
    const ov = enemy.override || enemy.overwrittenData || null;
    let ovRange = baseRangeRadius;
    if (ov && ov.attributes) {
      for (const [k, v] of Object.entries(ov.attributes)) {
        if (v && typeof v === 'object' && v.m_defined) base[k] = v.m_value;
        else if (typeof v === 'number') base[k] = v;
      }
    }
    if (ov && ov.rangeRadius != null) {
      if (typeof ov.rangeRadius === 'object' && ov.rangeRadius.m_defined) ovRange = Number(ov.rangeRadius.m_value) || ovRange;
      else if (typeof ov.rangeRadius === 'number' && ov.rangeRadius >= 0) ovRange = ov.rangeRadius;
    }
    const adds = {};
    const muls = {};
    let rangeMul = 1;
    const eid = enemy.enemyId || enemy.enemy_id || enemy.id;
    const mapKey = { max_hp: 'maxHp', hp: 'maxHp', atk: 'atk', def: 'def', magic_resistance: 'magicResistance', move_speed: 'moveSpeed', mass_level: 'massLevel' };
    for (const r of (activeFlatRunes || [])) {
      if (!r || !r.key) continue;
      const isAttr = r.key.startsWith('enemy_attribute');
      const isRadius = r.key === 'enemy_attackradius_mul' || r.key === 'enemy_attack_radius_mul';
      if (!isAttr && !isRadius) continue;
      const bbs = Array.isArray(r.blackboard) ? r.blackboard : Object.entries(r.blackboard || {}).map(([key, v]) => ({ key, value: Number(v), valueStr: typeof v === 'string' ? v : null }));
      const selFilter = r.selector && Array.isArray(r.selector.enemyIdFilter) ? r.selector.enemyIdFilter : null;
      if (selFilter && selFilter.length && !selFilter.includes(eid)) continue;
      const wl = bbs.find((x) => x.key === 'enemy' || x.key === 'enemies');
      if (wl && wl.valueStr && !/^(any|all)$/i.test(wl.valueStr.trim())) {
        const set = new Set(wl.valueStr.split('|').map((s) => s.trim()));
        if (!set.has(eid)) continue;
      }
      if (isRadius) {
        const sc = bbs.find((x) => x.key === 'scale' || x.key === 'value' || x.key === 'range_radius');
        if (sc && Number.isFinite(Number(sc.value)) && Number(sc.value) > 0) rangeMul *= Number(sc.value);
        continue;
      }
      for (const e of bbs) {
        const k = mapKey[e.key];
        if (!k || !Number.isFinite(Number(e.value))) continue;
        if (r.key === 'enemy_attribute_mul') muls[k] = (muls[k] == null ? 1 : muls[k]) * Number(e.value);
        else if (r.key === 'enemy_attribute_additive_mul') muls[k] = (muls[k] == null ? 1 : muls[k]) + Number(e.value);
        else if (r.key === 'enemy_attribute_add') adds[k] = (adds[k] || 0) + Number(e.value);
      }
    }
    const eff = Object.assign({}, base);
    for (const k of ['maxHp', 'atk', 'def', 'magicResistance', 'moveSpeed', 'massLevel']) {
      eff[k] = (Number(base[k] || 0) + (adds[k] || 0)) * (muls[k] == null ? 1 : muls[k]);
    }
    eff.rangeRadius = ovRange > 0 ? ovRange * rangeMul : 0;
    rawBase.rangeRadius = ovRange;
    return { base: rawBase, eff, rangeMul, applyWay };
  }

  function computeStageWaveRows() {
    if (!S.stageBundle) return [];
    const wavesRaw = S.stageBundle.waves;
    const waves = Array.isArray(wavesRaw) ? wavesRaw : (wavesRaw && Array.isArray(wavesRaw.waves) ? wavesRaw.waves : []);
    const routesRaw = S.stageBundle.routes;
    const routes = Array.isArray(routesRaw) ? routesRaw : (routesRaw && Array.isArray(routesRaw.routes) ? routesRaw.routes : []);
    const enemies = S.stageBundle.enemies || [];
    const enemyByKey = new Map(enemies.map((e) => [e.enemyId || e.enemy_id || e.id, e]));
    const mm = Number(S.stageBundle.moveMultiplier || 0.5);
    const rows = [];
    let waveOffset = 0;

    waves.forEach((w, wi) => {
      waveOffset += Number(w.preDelay || 0);
      const frags = Array.isArray(w.fragments) ? w.fragments : [];
      let fragOffset = waveOffset;
      frags.forEach((f, fi) => {
        fragOffset += Number(f.preDelay || 0);
        const acts = Array.isArray(f.actions) ? f.actions : [];
        for (const a of acts) {
          const isSpawn = a.actionType === 'SPAWN' || a.actionType === 0 || a.actionType == null;
          if (!isSpawn || !a.key) continue;
          const spawnSec = fragOffset + Number(a.preDelay || 0);
          const spawnFrame = Math.round(spawnSec * FPS);
          const e = enemyByKey.get(a.key) || {};
          const rawLv = e.levelsStats || (typeof e.levels_stats_json === 'string' ? safeJson(e.levels_stats_json, []) : []);
          const ms = Number((e.attributes && e.attributes.moveSpeed) || (rawLv[0] && rawLv[0].attributes && rawLv[0].attributes.moveSpeed) || 1);
          const rt = routes[a.routeIndex];
          const durF = estimateRouteFrames(rt, ms, mm);

          rows.push({
            waveLabel: `W${wi + 1}-F${fi + 1}`,
            enemyKey: a.key,
            enemyName: e.nameZh || e.name_zh || a.key,
            level: String(e.level || e.enemyLevel || e.enemy_level || 'NORMAL').toUpperCase(),
            count: Number(a.count || 1),
            spawnFrame,
            routeIndex: a.routeIndex,
            effSpeed: ms * mm,
            exitFrame: Number.isFinite(durF) ? spawnFrame + durF : null,
          });
        }
      });
    });
    rows.sort((a, b) => a.spawnFrame - b.spawnFrame);
    return rows;
  }

  function renderEffectiveEnemiesList() {
    const listEl = $('map-enemy-list');
    const enemies = (S.stageBundle && S.stageBundle.enemies) || [];
    $('map-enemy-count').textContent = String(enemies.length);
    if (!enemies.length) {
      listEl.innerHTML = '<div class="empty-hint" style="grid-column:1/-1">无关卡敌人</div>';
      return;
    }
    const mm = (S.stageBundle && S.stageBundle.moveMultiplier) || 0.5;
    const { flat } = getSelectedRunesExpanded();
    const waveRows = computeStageWaveRows();
    const routeByEnemy = new Map();
    for (const w of waveRows) {
      if (w.routeIndex >= 0 && !routeByEnemy.has(w.enemyKey)) routeByEnemy.set(w.enemyKey, w.routeIndex);
    }

    const enriched = enemies.slice(0, 24).map((e) => {
      const eid = e.enemyId || e.enemy_id || e.id;
      const { base, eff, rangeMul, applyWay } = computeEffectiveEnemyStats(e, flat);
      const immObj = e.immunities || (typeof e.immunities_json === 'string' ? safeJson(e.immunities_json, {}) : {});
      const immFull = [...new Set(Object.entries(immObj).filter(([, v]) => v === true).map(([k]) => IMMUNITY_ZH[k] || k))];
      const immShort = [...new Set(Object.entries(immObj).filter(([, v]) => v === true).map(([k]) => IMMUNITY_SHORT[k] || ''))].filter(Boolean);
      const lv = String(e.level || e.enemyLevel || e.enemy_level || 'NORMAL').toUpperCase();
      const name = e.nameZh || e.name_zh || e.name || eid;
      const hpUp = Math.round(eff.maxHp) !== Math.round(base.maxHp || 0);
      const atkUp = Math.round(eff.atk) !== Math.round(base.atk || 0);
      const rangeRadius = eff.rangeRadius || 0;
      const rangeBoosted = rangeMul > 1.01;
      const tag = lv === 'BOSS' ? '领袖' : (immShort[0] || (lv === 'ELITE' ? '精英' : ''));
      return { eid, name, lv, base, eff, hpUp, atkUp, rangeRadius, baseRangeRadius: base.rangeRadius || 0, rangeMul, rangeBoosted, applyWay, immFull, tag, routeIdx: routeByEnemy.get(eid) };
    });

    listEl.innerHTML = enriched.map((e, i) => `
      <div class="enemy-mini-tile${S.pinnedEnemyPreviewId === e.eid ? ' range-pinned' : ''}" data-eidx="${i}" title="悬停/点击在地图查看攻击范围">
        ${renderEnemyIconHtml(e.eid, { size: 36, name: e.name, level: e.lv })}
        <span class="enemy-mini-hp mono${e.hpUp ? ' boosted' : ''}">${esc(fmtCompactHp(e.eff.maxHp))}</span>
        ${e.rangeRadius > 0
          ? `<span class="enemy-mini-range mono${e.rangeBoosted ? ' boosted' : ''}">${e.rangeRadius.toFixed(1)}格</span>`
          : (e.tag ? `<span class="enemy-mini-tag">${esc(e.tag)}</span>` : '')}
      </div>
    `).join('');
    hydrateIconImages(listEl);

    listEl.querySelectorAll('.enemy-mini-tile').forEach((tile) => {
      const e = enriched[Number(tile.dataset.eidx)];
      if (!e) return;
      const makeSpec = () => ({
        enemyId: e.eid,
        name: e.name,
        rangeRadius: e.rangeRadius,
        baseRangeRadius: e.baseRangeRadius,
        rangeMul: e.rangeMul,
        applyWay: e.applyWay,
        level: e.lv,
      });
      tile.addEventListener('click', () => {
        if (!S.tacticalMap) return;
        S.pinnedEnemyPreviewId = (S.pinnedEnemyPreviewId === e.eid) ? null : e.eid;
        S.tacticalMap.setPreviewEnemyRange(S.pinnedEnemyPreviewId ? makeSpec() : null);
        renderEffectiveEnemiesList();
      });
      tile.addEventListener('mouseenter', () => {
        if (S.tacticalMap) {
          if (e.routeIdx != null) S.tacticalMap.setHoverRoute(e.routeIdx);
          if (!S.pinnedEnemyPreviewId) S.tacticalMap.setPreviewEnemyRange(makeSpec());
        }
        const immHtml = e.immFull.length
          ? `<div class="ft-meta">${e.immFull.map((x) => `<span class="ft-pill crimson">${esc(x)}</span>`).join('')}</div>`
          : '';
        showFloatingTooltip(tile, `
          <div class="ft-head">
            <span>${esc(e.name)}</span>
            <span class="ft-pill ${e.lv === 'BOSS' ? 'crimson' : (e.lv === 'ELITE' ? 'amber' : '')}">${esc(ENEMY_LV_ZH[e.lv] || e.lv)}</span>
          </div>
          <div class="ft-stats mono">
            <span>生命 <b class="${e.hpUp ? 'up' : ''}">${Math.round(e.eff.maxHp || 0)}</b></span>
            <span>攻击 <b class="${e.atkUp ? 'up' : ''}">${Math.round(e.eff.atk || 0)}</b></span>
            <span>防御 <b>${Math.round(e.eff.def || 0)}</b></span>
            <span>法抗 <b>${Math.round(e.eff.magicResistance || 0)}</b></span>
            <span>移速 <b>${((e.eff.moveSpeed || 0) * mm).toFixed(2)}</b></span>
            <span>射程 <b class="${e.rangeBoosted ? 'up' : ''}">${e.rangeRadius > 0 ? `${e.rangeRadius.toFixed(1)}格` : '近战'}</b></span>
          </div>
          ${immHtml}
        `);
      });
      tile.addEventListener('mouseleave', () => {
        hideFloatingTooltip();
        if (S.tacticalMap) {
          S.tacticalMap.setHoverRoute(null);
          if (!S.pinnedEnemyPreviewId) S.tacticalMap.setPreviewEnemyRange(null);
        }
      });
    });
  }

  // ==================== Unified Tactical Map Sync ====================
  async function refreshMapRangeOverlay() {
    const charId = S.mapRangeOpId;
    if (!charId || !api) {
      S.mapRangeGrids = [{ col: 0, row: 0 }, { col: 1, row: 0 }, { col: 2, row: 0 }, { col: 1, row: 1 }, { col: 1, row: -1 }];
      return;
    }
    const bundle = await ensureOperatorBundle(charId);
    const phases = (bundle && bundle.phases) || [];
    const ph = phases[phases.length - 1] || phases[0];
    const rangeId = ph && (ph.rangeId || ph.range_id);
    if (!rangeId) {
      S.mapRangeGrids = [{ col: 0, row: 0 }, { col: 1, row: 0 }];
      return;
    }
    try {
      const rg = await api.getRangeGrid(rangeId);
      S.mapRangeGrids = (rg && Array.isArray(rg.grids)) ? rg.grids : [{ col: 0, row: 0 }];
    } catch (_) {
      S.mapRangeGrids = [{ col: 0, row: 0 }];
    }
  }

  async function renderCockpitMap() {
    if (!S.tacticalMap) return;
    const md = S.stageBundle ? S.stageBundle.mapData : null;
    const routes = S.stageBundle ? S.stageBundle.routes : [];
    const routesArr = Array.isArray(routes) ? routes : (routes && Array.isArray(routes.routes) ? routes.routes : []);
    const mm = (S.stageBundle && S.stageBundle.moveMultiplier) || 0.5;
    $('map-move-mult').textContent = `移速×${mm}`;

    const waveRows = computeStageWaveRows();
    const routeWeights = new Map();
    for (const w of waveRows) {
      if (w.routeIndex >= 0) routeWeights.set(w.routeIndex, (routeWeights.get(w.routeIndex) || 0) + Math.max(1, w.count || 1));
    }

    const rSel = $('map-route-select');
    if (rSel && rSel.dataset.count !== String(routesArr.length)) {
      rSel.dataset.count = String(routesArr.length);
      rSel.innerHTML = routesArr.map((_, i) => `<option value="${i}">路线 #${i}</option>`).join('');
      S.mapRouteFilter = 0;
    }
    if (rSel) rSel.classList.toggle('hidden', S.mapRouteMode !== 'single');

    const ops = playbookOps();
    if (!S.mapRangeOpId || !ops.some((o) => o.charId === S.mapRangeOpId || o.unitId === S.mapRangeOpId)) {
      const preferred = ops.find((o) => o.charId === 'char_2025_shu' || o.charId === 'char_4056_titi') || ops.find((o) => Array.isArray(o.tile)) || ops[0];
      if (preferred) {
        S.mapRangeOpId = preferred.charId || preferred.unitId;
        if (Array.isArray(preferred.tile)) S.mapSelectedTile = { col: preferred.tile[0], row: preferred.tile[1] };
        S.mapDirection = preferred.direction || 'LEFT';
      }
    }
    await refreshMapRangeOverlay();

    const forbiddenTiles = computeForbiddenTiles(md);
    const snap = computeBattlefieldSnapshot(S.playheadFrame);

    S.tacticalMap.setData({
      mapData: md,
      routes: routesArr,
      routeWeights,
      routeMode: S.mapRouteMode,
      routeFilter: S.mapRouteFilter,
      forbiddenTiles,
      selectedTile: S.mapSelectedTile,
      direction: S.mapDirection,
      rangeGrids: S.mapRangeGrids,
      selectedOpId: S.mapRangeOpId,
      selectedOpLabel: opDisplayName(S.mapRangeOpId),
      squadMarkers: snap.squadMarkers,
      liveEnemies: snap.liveEnemies,
      showChannels: S.mapShowChannels !== false,
      showAllEnemyRanges: Boolean(S.mapShowEnemyRanges),
    });
  }

  function bindCockpitMapAndRunes() {
    $('map-route-mode').addEventListener('change', (e) => {
      S.mapRouteMode = e.target.value;
      $('map-route-select').classList.toggle('hidden', S.mapRouteMode !== 'single');
      renderCockpitMap();
    });
    $('map-route-select').addEventListener('change', (e) => {
      S.mapRouteFilter = Number(e.target.value || 0);
      renderCockpitMap();
    });

    // Map tool pills: 通道线 / 划线 / 清线 / 敌射程
    const chBtn = $('btn-map-channels');
    if (chBtn) {
      S.mapShowChannels = true;
      chBtn.addEventListener('click', () => {
        S.mapShowChannels = !S.mapShowChannels;
        chBtn.classList.toggle('active', S.mapShowChannels);
        if (S.tacticalMap) S.tacticalMap.setShowChannels(S.mapShowChannels);
      });
    }
    const drawBtn = $('btn-map-draw');
    const clearBtn = $('btn-map-clear-lines');
    if (drawBtn) {
      S.mapDrawMode = false;
      drawBtn.addEventListener('click', () => {
        S.mapDrawMode = !S.mapDrawMode;
        drawBtn.classList.toggle('amber-active', S.mapDrawMode);
        if (S.mapDrawMode) closeMapPopover();
        if (S.tacticalMap) S.tacticalMap.setDrawMode(S.mapDrawMode);
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        if (S.tacticalMap) S.tacticalMap.clearUserLines();
      });
    }
    const erBtn = $('btn-map-enemy-ranges');
    if (erBtn) {
      S.mapShowEnemyRanges = false;
      erBtn.addEventListener('click', () => {
        S.mapShowEnemyRanges = !S.mapShowEnemyRanges;
        erBtn.classList.toggle('warn-active', S.mapShowEnemyRanges);
        if (S.tacticalMap) S.tacticalMap.setShowAllEnemyRanges(S.mapShowEnemyRanges);
      });
    }

    // Playback buttons (both Topbar & Map Bottom-Left Capsule!)
    const togglePlay = () => setPlaying(!S.isPlaying);
    $('btn-top-play').addEventListener('click', togglePlay);
    $('btn-play-toggle').addEventListener('click', togglePlay);
    $('btn-step-back').addEventListener('click', () => { setPlaying(false); setPlayheadFrame(S.playheadFrame - 1); });
    $('btn-step-fwd').addEventListener('click', () => { setPlaying(false); setPlayheadFrame(S.playheadFrame + 1); });

    // Right Pane tabs & Runes controls
    document.querySelectorAll('#right-pane .seg-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchRightTab(btn.dataset.rtab));
    });
    document.querySelectorAll('#rtab-inspector .mini-subtab').forEach((btn) => {
      btn.addEventListener('click', () => switchSubtab(btn.dataset.subtab));
    });
    $('btn-toggle-right-pane').addEventListener('click', () => setRightPaneOpen(!S.rightPaneOpen));
    $('btn-close-right-pane').addEventListener('click', () => setRightPaneOpen(false));
    $('telemetry-pill').addEventListener('click', () => {
      if (S.activeTab !== 'cockpit') switchTab('cockpit');
      setRightPaneOpen(true, 'inspector', 'diag');
    });
    $('btn-ribbon-diag').addEventListener('click', () => setRightPaneOpen(true, 'inspector', 'diag'));

    $('crisis-season-select').addEventListener('change', async (e) => {
      S.activeSeasonId = e.target.value;
      S.activeRuneIds.clear();
      renderCrisisRuneList();
      renderEffectiveEnemiesList();
      await renderCockpitMap();
      await runSimulation();
    });
    $('btn-clear-runes').addEventListener('click', async () => {
      S.activeRuneIds.clear();
      renderCrisisRuneList();
      renderEffectiveEnemiesList();
      await renderCockpitMap();
      await runSimulation();
      toast('已清空已选词条', 'ok');
    });
    $('btn-toggle-manual-rune').addEventListener('click', () => {
      $('manual-rune-form').classList.toggle('hidden');
    });
    $('manual-rune-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = $('mr-key').value.trim();
      const score = Math.max(0, Math.min(100, Math.round(Number($('mr-score').value || 0))));
      const mutex = $('mr-mutex').value.trim() || null;
      const enemyWl = $('mr-enemy').value.trim();
      const desc = $('mr-desc').value.trim() || key;
      let bb = {};
      if ($('mr-bb').value.trim()) {
        try { bb = JSON.parse($('mr-bb').value.trim()); } catch (err) { toast(`参数格式错误：${err.message}`, 'err'); return; }
      }
      if (enemyWl) bb.enemy = enemyWl;
      const runeId = `manual_${Date.now().toString(36)}`;
      S.manualRunes.push({ runeId, key, score, mutexGroupKey: mutex, blackboard: bb, description: `[手工] ${desc}` });
      S.activeRuneIds.add(runeId);
      $('manual-rune-form').reset();
      $('mr-score').value = '2';
      $('manual-rune-form').classList.add('hidden');
      renderCrisisRuneList();
      renderEffectiveEnemiesList();
      await renderCockpitMap();
      await runSimulation();
      toast(`已录入应急词条 ${key} (+${score}分)`, 'ok');
    });
  }

  // ==================== WORKSPACE 2: 筛号 (Downgrade Prober & 50-Account Matcher) ====================
  async function runDowngradeProbe() {
    if (!api || !S.playbook) { toast('桌面端未就绪，无法运行压配探底', 'warn'); return; }
    $('probe-elapsed').textContent = '探底计算中…';
    try {
      const rep = await api.probeDowngrades(S.playbook, {});
      S.probeReport = rep;
      renderProbeReport(rep);
      if (S.timelineCanvas) S.timelineCanvas.setData({ aggroInversions: collectAggroInversions() });
    } catch (err) {
      toast(`压配探底失败：${err.message || err}`, 'err');
      $('probe-elapsed').textContent = '探底失败';
    }
  }

  function renderProbeReport(rep) {
    if (!rep) return;
    const l1 = rep.layer1 || {};
    const l2 = rep.layer2 || {};
    const perOp = l1.perOperator || rep.perOperator || {};
    const vPool = l1.vanguardPool || rep.vanguardPool || null;
    const joint = l2.jointSafeBuilds || rep.jointBaseline || null;
    const alerts = rep.alerts || l1.alerts || [];
    const stats = rep.stats || {};
    const baseBuilds = (rep.baseline && rep.baseline.builds) || {};

    $('probe-elapsed').textContent = `耗时 ${Number(stats.elapsedMs || 0).toFixed(1)} ms`;
    $('probe-sims-stat').textContent = `${stats.sims || 0} 次仿真`;

    const vgEl = $('probe-vanguard-pool');
    if (vPool) {
      const extra = vPool.pooledExtraDpBudget != null ? `+${vPool.pooledExtraDpBudget} 费` : `联合≥潜${vPool.jointPotentialFloor}`;
      vgEl.textContent = vPool.coupledCollapse ? `${extra} (联合耦合!)` : `${extra} · 联合≥潜${vPool.jointPotentialFloor}`;
      vgEl.className = `kpi-val mono ${vPool.coupledCollapse ? 'bad' : 'good'}`;
    } else {
      vgEl.textContent = '编队无先锋';
      vgEl.className = 'kpi-val mono muted';
    }

    const locks = l1.hardLockedPotentials || [];
    const lockBox = $('probe-hard-locks');
    if (locks.length) {
      lockBox.innerHTML = locks.map((x) => `
        <span class="lock-chip">
          ${renderAvatarWithSkillHtml(x.charId, { size: 26, skillSize: 16, showRarity: true })}
          <span>${esc(opDisplayName(x.charId))}</span>
          <span class="mono">≥潜${x.minPotential}</span>
        </span>
      `).join('');
      hydrateIconImages(lockBox);
    } else {
      lockBox.innerHTML = '<span class="kpi-val good" style="font-size:13px">✓ 全员 1 潜可用</span>';
    }

    const aggroAlerts = alerts.filter((a) => a && (a.code === 'DEPLOY_ORDER_INVERSION' || a.code === 'VANGUARD_POOLED_DP_COLLAPSE' || a.code === 'BASELINE_FAILED'));
    const aggroEl = $('probe-aggro-status');
    const banner = $('probe-aggro-banner');
    const localizeProbeMsg = (rawMsg) => String(rawMsg || '')
      .replace(/\bchar_[A-Za-z0-9_]+\b/g, (id) => opDisplayName(id))
      .replace(/\bpotential=(\d+)/g, '潜能=$1')
      .replace(/\bskillLevel=(\d+)/g, '专精=$1')
      .replace(/\bmoduleLevel=(\d+)/g, '模组=$1')
      .replace(/\blevel=(\d+)/g, '等级=$1');
    if (aggroAlerts.length) {
      // Group verbose per-potential inversion alerts concisely by operator so the banner stays crisp
      const deduped = [];
      const invByChar = new Map();
      for (const a of aggroAlerts) {
        if (a.code === 'DEPLOY_ORDER_INVERSION' && a.charId) {
          const key = `${a.charId}|${(a.inversions || []).map((x) => `${x.before}->${x.after}`).join(',')}`;
          const prev = invByChar.get(key);
          if (!prev || Number(a.value) > Number(prev.value)) invByChar.set(key, a);
        } else {
          deduped.push(localizeProbeMsg(a.message));
        }
      }
      for (const a of invByChar.values()) deduped.push(localizeProbeMsg(a.message));
      aggroEl.textContent = `⚠ ${deduped.length} 类耦合告警`;
      aggroEl.className = 'kpi-val bad';
      banner.innerHTML = deduped.map((m) => `<div>⚠ ${esc(m)}</div>`).join('');
      banner.classList.remove('hidden');
    } else {
      aggroEl.textContent = '✓ 无仇恨序翻转';
      aggroEl.className = 'kpi-val good';
      banner.classList.add('hidden');
    }

    $('btn-apply-joint-baseline').disabled = !joint;

    const tbody = $('probe-tbody');
    const squad = rep.squad || Object.keys(perOp).map((charId) => ({ charId, role: perOp[charId].role }));
    if (!squad.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">无编队干员数据</td></tr>';
      return;
    }
    const fmtBuild = (b) => (b ? `潜${b.potential || 6} / ${fmtSkillLv(b.skillLevel || 10)} / 模${b.moduleLevel || 0} / ${b.level || 90}级` : '--');
    tbody.innerHTML = squad.map((s) => {
      const p = perOp[s.charId] || {};
      const fl = p.floors || {};
      const bb = baseBuilds[s.charId] || {};
      const jb = joint ? joint[s.charId] : null;
      return `
        <tr>
          <td>
            <div class="op-inline">
              ${renderAvatarWithSkillHtml(s.charId, { size: 28, skillSize: 16, showRarity: true })}
              <span>${esc(opDisplayName(s.charId))}</span>
            </div>
          </td>
          <td class="muted">${esc(ROLE_ZH[s.role || p.role] || s.role || '--')}</td>
          <td class="mono muted">${fmtBuild(bb)}</td>
          <td class="mono">${fmtBuild(fl)}</td>
          <td class="mono" style="color:#6ee7b7">${fmtBuild(jb)}</td>
          <td>${p.aggroFlipped ? '<span class="state-pill fail">⚠ 仇恨翻转</span>' : '<span class="state-pill pass">安全</span>'}</td>
        </tr>
      `;
    }).join('');
    hydrateIconImages(tbody);
  }

  async function applyJointSafeBaseline() {
    const joint = S.probeReport && ((S.probeReport.layer2 && S.probeReport.layer2.jointSafeBuilds) || S.probeReport.jointBaseline);
    if (!joint) return;
    for (const op of playbookOps()) {
      const jb = joint[op.charId] || joint[op.unitId];
      if (!jb) continue;
      op.build = Object.assign({}, op.build || {}, jb);
      delete op.stats;
      await resolveUnitStats(op);
    }
    renderSquadList();
    await runSimulation();
    toast('已套用全队联合安全基线并重算', 'ok');
  }

  async function refreshAccountsList() {
    if (!api) return;
    try {
      const res = await api.listAccounts();
      S.accounts = normalizeList(res, 'accounts');
      $('account-pool-count').textContent = `${S.accounts.length} 号`;
    } catch (err) {
      console.warn('listAccounts failed', err);
    }
  }

  async function runRosterMatch() {
    if (!api || !S.playbook) { toast('桌面端未就绪', 'warn'); return; }
    await refreshAccountsList();
    if (!S.accounts.length) {
      toast('账号池为空，请先导入或点击「生成 50 号测试池」', 'warn');
      return;
    }
    try {
      const res = await api.matchGuildRoster(S.playbook, null, {});
      S.matchResult = res;
      if (res && res.probe && !S.probeReport) {
        S.probeReport = res.probe;
        renderProbeReport(res.probe);
      }
      renderRosterMatchResult();
      const ms = Number(res.elapsedMs != null ? res.elapsedMs : (res.stats && res.stats.elapsedMs) || 0).toFixed(1);
      toast(`完成 ${S.accounts.length} 号全队实算筛号 (${ms}ms)`, 'ok');
    } catch (err) {
      toast(`全组筛号失败：${err.message || err}`, 'err');
    }
  }

  function renderRosterMatchResult() {
    const res = S.matchResult;
    if (!res) return;
    const ms = Number(res.elapsedMs != null ? res.elapsedMs : (res.stats && res.stats.elapsedMs) || 0).toFixed(1);
    $('match-elapsed').textContent = `耗时 ${ms} ms`;
    const rows = res.results || [];
    const tiers = res.tiers || {};
    const cnt = (k) => (Array.isArray(tiers[k]) ? tiers[k].length : rows.filter((r) => r.tier === k).length);
    $('tier-cnt-ALL').textContent = String(rows.length);
    $('tier-cnt-DIRECT_READY').textContent = String(cnt('DIRECT_READY'));
    $('tier-cnt-NEEDS_VERIFY_MASTERY_MOD').textContent = String(cnt('NEEDS_VERIFY_MASTERY_MOD'));
    $('tier-cnt-TRAINABLE').textContent = String(cnt('TRAINABLE'));
    $('tier-cnt-HARD_POT_BLOCKED').textContent = String(cnt('HARD_POT_BLOCKED'));

    const filtered = S.activeTierFilter === 'ALL' ? rows : rows.filter((r) => r.tier === S.activeTierFilter);
    const tbody = $('roster-match-tbody');
    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">当前筛选档位无匹配账号</td></tr>';
      return;
    }

    tbody.innerHTML = filtered.map((r) => {
      const src = String(r.sourceFormat || '').toLowerCase();
      const srcLabel = src === 'skland' ? '森空岛' : (src === 'maa' ? 'MAA' : (r.sourceFormat || '--'));
      const friendHtml = r.friendSupport
        ? `<div class="friend-cell">${renderAvatarWithSkillHtml(r.friendSupport, { size: 28, skillSize: 16, showRarity: true })}<span>${esc(opDisplayName(r.friendSupport))}</span></div>`
        : '<span class="muted-sm">自给自足</span>';

      const chips = [];
      if (Array.isArray(r.upgrades) && r.upgrades.length) {
        for (const u of r.upgrades.slice(0, 3)) {
          chips.push(`<span class="note-chip upgrade">补 ${esc(opDisplayName(u.charId))} ${esc(UPGRADE_FIELD_ZH[u.field] || u.field)} ${esc(u.from)}→${esc(u.to)}</span>`);
        }
        if (r.upgrades.length > 3) chips.push(`<span class="note-chip">+${r.upgrades.length - 3}</span>`);
      }
      if (Array.isArray(r.needsVerifyFields) && r.needsVerifyFields.length) {
        for (const v of r.needsVerifyFields.slice(0, 3)) {
          chips.push(`<span class="note-chip verify">核实 ${esc(opDisplayName(v.charId))}·${v.field === 'skillLevel' ? '专精' : '模组'}</span>`);
        }
      }
      if (Array.isArray(r.blockers) && r.blockers.length) {
        for (const b of r.blockers.slice(0, 3)) {
          chips.push(`<span class="note-chip block">${esc(opDisplayName(b.charId))} ${b.reason === 'MISSING' ? '缺人' : `潜${b.have || 0}<${b.need}`}</span>`);
        }
      }
      if (!chips.length) {
        chips.push(`<span class="note-chip ok">${esc(r.reason || '全部达标 · 零告警')}</span>`);
      }

      const minDp = r.sim && r.sim.minDpMargin != null ? `${r.sim.minDpMargin} 费` : '--';
      const canApply = r.tier !== 'HARD_POT_BLOCKED';
      return `
        <tr>
          <td><strong>${esc(r.name || r.accountId)}</strong></td>
          <td><span class="src-badge ${src}">${esc(srcLabel)}</span></td>
          <td><span class="tier-tag ${esc(r.tier)}">${esc(r.label || r.tier)}</span></td>
          <td>${friendHtml}</td>
          <td><div class="note-chips">${chips.join('')}</div></td>
          <td class="mono">${esc(minDp)}</td>
          <td>
            <div class="btn-row">
              <button class="btn btn-sm ${canApply ? 'btn-primary' : ''}" data-apply-acc="${esc(r.accountId)}" data-friend="${esc(r.friendSupport || '')}">套用并开悬浮窗</button>
              <button class="btn-ghost-sm" data-del-acc="${esc(r.accountId)}" title="删除该账号">×</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
    hydrateIconImages(tbody);

    tbody.querySelectorAll('[data-apply-acc]').forEach((btn) => {
      btn.addEventListener('click', () => applyAccountAndOpenHud(btn.dataset.applyAcc, btn.dataset.friend || null));
    });
    tbody.querySelectorAll('[data-del-acc]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!api) return;
        await api.deleteAccount(btn.dataset.delAcc);
        await refreshAccountsList();
        if (S.accounts.length) await runRosterMatch();
        else { S.matchResult = null; $('roster-match-tbody').innerHTML = '<tr><td colspan="7" class="empty-cell">账号池已空</td></tr>'; }
      });
    });
  }

  async function applyAccountAndOpenHud(accountId, friendCharId) {
    const acc = S.accounts.find((a) => a.accountId === accountId);
    if (!acc) { toast('未在账号池中找到该账号详情', 'warn'); return; }
    for (const op of playbookOps()) {
      const cid = op.charId || op.unitId;
      if (cid === friendCharId) {
        op.build = Object.assign({}, op.build || {}, { elite: 2, level: 90, potential: 6, trust: 100, skillLevel: 10, moduleLevel: op.build && op.build.moduleId ? 3 : 0 });
      } else if (acc.operators && acc.operators[cid]) {
        const own = acc.operators[cid];
        const sIdx = (op.build && op.build.skillIndex) || op.skillIndex || 1;
        const mId = (op.build && op.build.moduleId) || null;
        op.build = Object.assign({}, op.build || {}, {
          elite: own.elite != null ? own.elite : 2,
          level: own.level != null ? own.level : 90,
          potential: own.potential != null ? own.potential : 1,
          trust: own.trust != null ? own.trust : 100,
          skillLevel: own.hasMasteryInfo && own.skills && own.skills[sIdx] ? own.skills[sIdx] : (own.elite >= 2 ? 10 : 7),
          moduleLevel: mId ? (own.hasModuleInfo && own.unlockedModules ? (own.unlockedModules[mId] || 0) : 3) : 0,
        });
      }
      delete op.stats;
      await resolveUnitStats(op);
    }
    renderSquadList();
    const sim = await runSimulation();
    const label = `${acc.name || acc.accountId}${friendCharId ? ` · 借${opDisplayName(friendCharId)}` : ''}`;
    if (api) {
      try {
        await api.openHud({ playbook: S.playbook, simResult: sim, accountLabel: label });
        toast(`已套用「${label}」并推送至 MuMu 12 悬浮窗`, 'ok');
      } catch (err) {
        toast(`打开悬浮窗失败：${err.message || err}`, 'err');
      }
    }
  }

  function bindRosterTab() {
    $('btn-run-probe').addEventListener('click', runDowngradeProbe);
    $('btn-apply-joint-baseline').addEventListener('click', applyJointSafeBaseline);
    $('btn-toggle-probe-details').addEventListener('click', () => {
      S.probeDetailsOpen = !S.probeDetailsOpen;
      $('probe-details-wrap').classList.toggle('hidden', !S.probeDetailsOpen);
      $('btn-toggle-probe-details').textContent = S.probeDetailsOpen ? '收起逐人详情' : '展开逐人详情';
    });
    $('btn-run-roster-match').addEventListener('click', runRosterMatch);

    $('btn-import-accounts-dialog').addEventListener('click', async () => {
      if (!api) return;
      const res = await api.importAccountsDialog();
      if (res && !res.canceled) {
        await refreshAccountsList();
        toast(`已导入账号，当前账号池 ${S.accounts.length} 号`, 'ok');
        await runRosterMatch();
      }
    });

    $('btn-paste-accounts-toggle').addEventListener('click', () => $('paste-accounts-box').classList.toggle('hidden'));
    $('btn-paste-accounts-cancel').addEventListener('click', () => $('paste-accounts-box').classList.add('hidden'));
    $('btn-paste-accounts-submit').addEventListener('click', async () => {
      if (!api) return;
      const raw = $('paste-accounts-text').value.trim();
      if (!raw) { toast('请先粘贴账号练度数据', 'warn'); return; }
      try {
        await api.importAccountsFromText(raw, $('paste-accounts-name').value.trim() || '剪贴板粘贴');
        $('paste-accounts-text').value = '';
        $('paste-accounts-box').classList.add('hidden');
        await refreshAccountsList();
        toast(`导入成功，当前账号池 ${S.accounts.length} 号`, 'ok');
        await runRosterMatch();
      } catch (err) {
        toast(`导入失败：${err.message || err}`, 'err');
      }
    });

    $('btn-gen-demo-accounts').addEventListener('click', async () => {
      if (!api) return;
      try {
        await api.generateDemoAccounts(50);
        await refreshAccountsList();
        toast('已生成 50 号测试池（森空岛 0..5 + MAA 1..6）', 'ok');
        await runRosterMatch();
      } catch (err) {
        toast(`生成测试池失败：${err.message || err}`, 'err');
      }
    });

    document.querySelectorAll('.tier-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        S.activeTierFilter = pill.dataset.tier;
        document.querySelectorAll('.tier-pill').forEach((p) => p.classList.toggle('active', p === pill));
        renderRosterMatchResult();
      });
    });
  }

  // ==================== WORKSPACE 3: 实战 (MuMu 12 Runtime, Windup Skill Icons, Exports & Sandbox) ====================
  async function refreshRuntimeStatus() {
    if (!api) return;
    try {
      const st = await api.getRuntimeStatus();
      applyRuntimeStatus(st);
    } catch (err) {
      console.warn('getRuntimeStatus failed', err);
    }
  }

  function applyRuntimeStatus(st) {
    if (!st) return;
    S.runtimeStatus = st;
    const ruler = st.ruler || {};
    const adb = st.adb || {};
    const hud = st.hud || {};
    const sidecars = st.sidecars || {};

    const hudPill = $('rt-hud-pill');
    const adbConnected = Boolean(adb.selectedSerial);
    hudPill.textContent = hud.open ? (adbConnected ? `已连 ${adb.selectedSerial}` : '悬浮窗运行中') : (adbConnected ? `就绪 ${adb.selectedSerial}` : '未连接');
    hudPill.className = `state-pill ${hud.open || adbConnected ? 'pass' : 'muted'}`;
    const topCtaLbl = $('top-hud-cta-label');
    if (topCtaLbl) topCtaLbl.textContent = hud.open ? '悬浮窗运行中' : '连 MuMu 开悬浮窗';

    const wsPill = $('rt-ws-pill');
    const wsOn = !!ruler.wsConnected || !!ruler.mockMode;
    wsPill.textContent = ruler.mockMode ? '模拟打点' : (ruler.wsConnected ? '费用尺已连' : (ruler.running ? '连接中' : '费用尺离线'));
    wsPill.className = `state-pill ${wsOn ? 'pass' : (ruler.running ? 'warn' : 'muted')}`;
    $('rt-sidecar-state').textContent = sidecars.costRulerOk ? '费用尺就绪' : '缺费用尺';
    $('rt-mock-toggle').checked = !!ruler.mockMode;

    $('foot-ws-led').className = `led ${wsOn ? 'on' : (ruler.running ? 'warn' : '')}`;
    $('foot-ws-text').textContent = ruler.mockMode ? '费用尺 模拟' : (ruler.wsConnected ? '费用尺 在线' : '费用尺 离线');

    const adbOn = !!adb.sessionOpen || (adb.instances && adb.instances.length > 0 && adb.selectedSerial);
    $('foot-adb-led').className = `led ${adb.sessionOpen ? 'on' : (adbOn ? 'warn' : '')}`;
    $('foot-adb-text').textContent = adb.selectedSerial ? `MuMu ${adb.selectedSerial}` : 'MuMu 未连';

    if (adb.adbPath && document.activeElement !== $('rt-adb-path')) $('rt-adb-path').value = adb.adbPath;
    if (adb.armed !== undefined) $('rt-arm-toggle').checked = !!adb.armed;

    const sel = $('rt-mumu-select');
    const list = adb.instances || [];
    const sig = JSON.stringify([list.map((i) => i.serial), adb.selectedSerial]);
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.innerHTML = list.length
        ? list.map((i) => `<option value="${esc(i.serial)}"${i.serial === adb.selectedSerial ? ' selected' : ''}>${esc(i.label || i.serial)}</option>`).join('')
        : '<option value="">自动探测 MuMu 12</option>';
    }

    const ttPill = $('rt-tt-pill');
    ttPill.textContent = sidecars.timelineToolOk ? 'PC 打轴器可用' : '双轨导出可用';
    ttPill.className = `state-pill ${sidecars.timelineToolOk ? 'pass' : 'muted'}`;

    if (Array.isArray(st.windupFrames) && st.windupFrames.length) {
      S.windupRecords = st.windupFrames.slice();
      renderWindupTable();
    }
  }

  function applyRuntimeTick(tick) {
    if (!tick) return;
    const f = Number(tick.frame || 0);
    $('rt-live-clock').textContent = fmtClock(f);
    $('rt-live-frame').textContent = `${Math.round(f)}帧`;
    $('rt-live-dp').textContent = tick.cost != null ? `${tick.cost} 费` : '-- 费';
    if (S.timelineCanvas) S.timelineCanvas.setLivePlayhead(f, true);
    if (!S.isPlaying) setPlayheadFrame(f, { fromTimeline: true });
  }

  function renderWindupTable() {
    const tbody = $('rt-windup-tbody');
    $('rt-windup-count').textContent = `${S.windupRecords.length} 条`;
    if (!S.windupRecords.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">暂无记录</td></tr>';
      return;
    }
    tbody.innerHTML = S.windupRecords.map((w) => {
      const sIdxM = /_(\d+)$/.exec(String(w.skillId || ''));
      const sIdx = sIdxM ? Number(sIdxM[1]) : 1;
      return `
        <tr>
          <td>
            <div class="op-inline">
              ${renderAvatarHtml(w.charId, { size: 24, showRarity: true })}
              <span>${esc(opDisplayName(w.charId))}</span>
            </div>
          </td>
          <td>
            <div class="skill-inline">
              ${renderSkillIconHtml(w.skillId || '', { size: 20, skillIndex: sIdx })}
              <span class="mono muted">${sIdx}技</span>
            </div>
          </td>
          <td class="mono" style="color:#6ee7b7;font-weight:700">${w.windupFrames}帧</td>
          <td class="mono">${w.baselineAspd || 100}</td>
        </tr>
      `;
    }).join('');
    hydrateIconImages(tbody);
  }

  function currentNamingPayload() {
    return {
      preset: '合约攻略',
      values: {
        合约编号: $('exp-cc-code').value.trim() || '#5',
        分数: $('exp-cc-score').value.trim() || '799',
        打法: $('exp-cc-style').value || 'C',
        编队编号: $('exp-cc-team').value.trim() || 'Mujica',
      },
    };
  }

  async function doExportAkpack() {
    if (!api) { toast('非桌面端无法保存 .akpack 文件', 'warn'); return; }
    try {
      const res = await api.exportAkpackDialog({
        meta: { name: (S.playbook && S.playbook.name) || 'Mujica 课题热更包', exportedFrom: 'Mujica CC Studio' },
        playbooks: S.playbook ? [S.playbook] : [],
        windupFrames: S.windupRecords,
        crisisRuneTrees: S.manualRunes.length ? [{ stageId: S.playbook && S.playbook.stage && S.playbook.stage.stageId, runes: S.manualRunes }] : [],
      });
      if (res && !res.canceled) {
        const kb = res.sizeBytes ? `${(res.sizeBytes / 1024).toFixed(1)} KB` : '';
        toast(`已导出 .akpack ${kb} → ${res.filePath || ''}`, 'ok');
      }
    } catch (err) {
      toast(`导出 .akpack 失败：${err.message || err}`, 'err');
    }
  }

  async function doExportTimeline(format) {
    if (!api) { toast('非桌面端无法导出文件', 'warn'); return; }
    try {
      const res = await api.exportTimelineDialog({
        format,
        playbook: S.playbook,
        simResult: S.simResult,
        naming: currentNamingPayload(),
      });
      if (res && !res.canceled) {
        const warnTxt = res.warnings && res.warnings.length ? `（含 ${res.warnings.length} 条不足5帧停帧提示）` : '';
        toast(`已导出 ${format.toUpperCase()}${warnTxt} → ${res.filePath || ''}`, 'ok');
      }
    } catch (err) {
      toast(`导出 ${format} 失败：${err.message || err}`, 'err');
    }
  }

  async function runSandboxMethod(methodName) {
    if (!api) {
      $('sandbox-output').textContent = JSON.stringify({ error: '非桌面端环境无法调用主进程战术沙盒' }, null, 2);
      return;
    }
    let args = {};
    const rawArgs = $('sandbox-args-input').value.trim();
    if (rawArgs) {
      try { args = JSON.parse(rawArgs); } catch (err) { toast(`沙盒参数格式无效：${err.message}`, 'err'); return; }
    } else {
      if (methodName === 'getBattlefieldSnapshot') args = { compact: true, minEnemyLevel: 'NORMAL' };
      else if (methodName === 'inspectWaveOrRoute') {
        const firstEnemy = S.playbook && S.playbook.enemies && S.playbook.enemies[0];
        args = { targetId: (firstEnemy && (firstEnemy.id || firstEnemy.enemyId)) || 'enemy#1' };
      } else if (methodName === 'queryCounterOperators') args = { tags: ['破甲', '跨免疫元素', '反隐'], excludeImmunities: [], useGuildAccountPool: true };
      else if (methodName === 'getOperatorPrimitives') {
        const firstOp = playbookOps()[0];
        args = { charId: (firstOp && firstOp.charId) || 'char_1042_phatm2' };
      } else if (methodName === 'simulatePlaybookPatch') args = { patchOps: [], opts: { evaluateStability: true } };
      else if (methodName === 'evaluatePlaybookStability') args = { includeSquadCoverage: true, maxProbedActions: 8 };
      else if (methodName === 'rankCandidateProposals') args = { includeSquadCoverage: true };
      else if (methodName === 'submitVerifiedProposal') args = { planJson: { token: S.lastSandboxToken }, rationale: '沙盒契约验证：已通过 30帧/秒 前向推演验真' };
    }
    try {
      const out = await api.sandboxCall(methodName, args);
      if (methodName === 'simulatePlaybookPatch' && out && out.token) S.lastSandboxToken = out.token;
      const text = JSON.stringify(out, null, 2);
      const bytes = new TextEncoder().encode(text).length;
      const approxTokens = Math.ceil(bytes / 3.5);
      $('sandbox-output').textContent = text;
      $('sandbox-bytes').textContent = `${bytes} B`;
      $('sandbox-tokens').textContent = `~${approxTokens} tok`;
    } catch (err) {
      $('sandbox-output').textContent = JSON.stringify({ error: String(err.message || err) }, null, 2);
    }
  }

  function bindRuntimeTab() {
    const openHudNow = async () => {
      if (!api) { toast('桌面端未就绪，无法呼出透明悬浮窗', 'warn'); return; }
      try {
        const res = api.quickConnectMumu
          ? await api.quickConnectMumu({
              playbook: S.playbook,
              simResult: S.simResult,
              accountLabel: (S.playbook && S.playbook.name) || '当前轴',
              autoArmPause: $('rt-arm-toggle') ? $('rt-arm-toggle').checked : true,
              customAdbPath: $('rt-adb-path') ? ($('rt-adb-path').value.trim() || undefined) : undefined,
            })
          : await api.openHud({ playbook: S.playbook, simResult: S.simResult, accountLabel: (S.playbook && S.playbook.name) || '当前轴' });
        if (res && res.status) applyRuntimeStatus(res.status);
        else await refreshRuntimeStatus();
        toast((res && res.summary) || '已连接 MuMu 12 并打开悬浮窗', (res && res.adbConnected) ? 'ok' : 'warn');
      } catch (err) {
        toast(`连接失败：${err.message || err}`, 'err');
      }
    };

    $('btn-open-hud').addEventListener('click', openHudNow);
    $('btn-rt-open-hud').addEventListener('click', openHudNow);
    $('btn-rt-push-hud').addEventListener('click', async () => {
      if (!api) return;
      await api.pushHudTimeline({ playbook: S.playbook, simResult: S.simResult, accountLabel: (S.playbook && S.playbook.name) || '当前轴' });
      toast('已推送最新轴', 'ok');
    });
    $('btn-rt-close-hud').addEventListener('click', async () => {
      if (!api) return;
      if (api.disconnectMumu) {
        const r = await api.disconnectMumu();
        if (r && r.status) applyRuntimeStatus(r.status);
      } else {
        await api.closeHud();
        await refreshRuntimeStatus();
      }
      toast('已断开并关闭悬浮窗');
    });

    $('btn-detect-mumu').addEventListener('click', async () => {
      if (!api) return;
      const res = await api.detectMumuInstances($('rt-adb-path').value.trim() || undefined);
      await refreshRuntimeStatus();
      const cnt = res && Array.isArray(res.instances) ? res.instances.length : 0;
      toast(`探测完成：发现 ${cnt} 个 MuMu 12 实例`, cnt > 0 ? 'ok' : 'warn');
    });
    $('rt-mumu-select').addEventListener('change', async (e) => {
      if (!api || !e.target.value) return;
      await api.selectMumuInstance(e.target.value);
      await refreshRuntimeStatus();
      toast(`已绑定实例 ${e.target.value}`, 'ok');
    });
    $('btn-test-pause').addEventListener('click', async () => {
      if (!api) return;
      const r = await api.testMumuPause();
      toast(r && r.ok !== false ? '已向 MuMu 发送测试停帧指令' : `停帧测试提示：${(r && r.error) || '请先连接 MuMu 12 实例'}`, r && r.ok !== false ? 'ok' : 'warn');
    });
    const syncArm = async () => {
      if (!api) return;
      await api.setAutoPauseArmed($('rt-arm-toggle').checked, Math.max(0, Number($('rt-lead-frames').value || 1)));
      await refreshRuntimeStatus();
    };
    $('rt-arm-toggle').addEventListener('change', syncArm);
    $('rt-lead-frames').addEventListener('change', syncArm);

    $('btn-start-ruler').addEventListener('click', async () => {
      if (!api) return;
      const r = await api.startCostRuler();
      if (r && r.status) applyRuntimeStatus(r.status); else await refreshRuntimeStatus();
      const failed = r && ((r.result && r.result.ok === false) || r.ok === false);
      const errMsg = (r && r.result && r.result.error) || (r && r.error) || '';
      toast(failed ? `启动费用尺失败：${errMsg}` : '托管费用尺已启动（已默认关闭遥测）', failed ? 'err' : 'ok');
    });
    $('btn-stop-ruler').addEventListener('click', async () => {
      if (!api) return;
      await api.stopCostRuler();
      await refreshRuntimeStatus();
      toast('费用尺已停止');
    });
    $('rt-mock-toggle').addEventListener('change', async (e) => {
      if (!api) return;
      await api.toggleDemoTicker(e.target.checked, { startFrame: 0, fps: FPS });
      await refreshRuntimeStatus();
      toast(e.target.checked ? '离线演练打点模拟器已启动' : '已停止离线打点模拟器', 'ok');
    });

    $('btn-exp-timelinetool').addEventListener('click', () => doExportTimeline('timelinetool'));
    $('btn-exp-arkpart').addEventListener('click', () => doExportTimeline('arkpart'));
    $('btn-exp-csv').addEventListener('click', () => doExportTimeline('csv'));
    $('btn-exp-akpack-rt').addEventListener('click', doExportAkpack);
    $('btn-export-akpack').addEventListener('click', doExportAkpack);

    $('btn-launch-tt-normal').addEventListener('click', async () => {
      if (!api) return;
      const r = await api.launchTimelineToolFallback({ playbook: S.playbook, simResult: S.simResult, elevate: false });
      const failed = r && ((r.launched && r.launched.ok === false) || r.ok === false);
      const errMsg = (r && r.launched && r.launched.error) || (r && r.error) || '';
      toast(failed ? `启动提示：${errMsg}` : '已呼出电脑端打轴器（普通权限）', failed ? 'warn' : 'ok');
    });
    $('btn-launch-tt-elevate').addEventListener('click', async () => {
      if (!api) return;
      const r = await api.launchTimelineToolFallback({ playbook: S.playbook, simResult: S.simResult, elevate: true });
      const failed = r && ((r.launched && r.launched.ok === false) || r.ok === false);
      const errMsg = (r && r.launched && r.launched.error) || (r && r.error) || '';
      toast(failed ? `启动提示：${errMsg}` : '已呼出电脑端打轴器（提权停帧模式）', failed ? 'warn' : 'ok');
    });

    document.querySelectorAll('.secondary-tray .seg-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchRtTray(btn.dataset.rttray));
    });
    document.querySelectorAll('.sandbox-call-btn').forEach((btn) => {
      btn.addEventListener('click', () => runSandboxMethod(btn.dataset.method));
    });
  }

  // ==================== Universal 3-Channel Import & External File Drag-and-Drop ====================
  function showImportFeedback(res, isErr) {
    const el = $('modal-import-result');
    el.className = `import-result${isErr ? ' err' : ''}`;
    if (isErr) {
      el.textContent = String(res);
    } else {
      const warns = (res.warnings || []).map((w) => `⚠ ${w.message || w}`).join('\n');
      el.textContent = `✓ 已识别类型：${res.detectedType || '未知'}\n${res.summary || '导入完成'}${warns ? `\n${warns}` : ''}`;
    }
    el.classList.remove('hidden');
  }

  async function afterUniversalImport(res) {
    if (!res || res.canceled) return;
    if (res.ok === false) {
      const msg = res.summary || res.error || '导入失败';
      showImportFeedback(msg, true);
      toast(`导入失败：${msg}`, 'err');
      return;
    }
    showImportFeedback(res, false);
    toast(`导入成功 (${res.detectedType || 'OK'})：${res.summary || ''}`, 'ok');

    const hotReloadTypes = new Set(['akpack', 'client_db', 'enemy_database', 'level_json', 'crisis_v2_table']);
    if (hotReloadTypes.has(res.detectedType)) {
      S.operatorBundles.clear();
      S.resolvedStats.clear();
      if (window.MujicaIcons && typeof window.MujicaIcons.bustCache === 'function') {
        window.MujicaIcons.bustCache();
      }
      if (api && typeof api.getAppInfo === 'function') {
        try {
          const info = await api.getAppInfo();
          S.appInfo = info;
          const ver = (info && (info.dbVersion || info.version)) || '80.4.0';
          const opCnt = (info && info.counts && info.counts.operators) || 473;
          const badgeStr = `v${ver} · ${opCnt}干员`;
          $('db-badge').textContent = badgeStr;
          $('rail-brand-tip').title = `Mujica CC Studio (${badgeStr})`;
        } catch (_) { /* ignore */ }
      }
    }

    await loadCatalogs();
    await refreshAccountsList();
    if (hotReloadTypes.has(res.detectedType)) {
      const curStageId = $('stage-select') && $('stage-select').value;
      if (curStageId) await selectStage(curStageId, false);
      renderSquadList();
      renderEffectiveEnemiesList();
      await renderCockpitMap();
    }
    if (res.detectedType === 'accounts' && S.activeTab === 'roster') await runRosterMatch();
  }

  function bytesToBase64(bytes) {
    const chunk = 0x8000;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
    }
    return btoa(parts.join(''));
  }

  async function handleDroppedFiles(fileList) {
    if (!fileList || !fileList.length) return;
    if (!api) { toast('桌面端未就绪，无法导入文件', 'warn'); return; }
    for (const file of Array.from(fileList)) {
      const isDbFile = /\.(?:db|sqlite|sqlite3)$/i.test(file.name);
      const nativePath = typeof api.getPathForFile === 'function' ? api.getPathForFile(file) : null;
      try {
        let payload;
        if (isDbFile && nativePath) {
          payload = { kind: 'client_db', fileName: file.name, filePath: nativePath };
        } else {
          const isBinary = isDbFile || /\.gz$|\.akpack$/i.test(file.name);
          const buf = await file.arrayBuffer();
          const bytes = new Uint8Array(buf);
          const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
          const isSqlite = bytes.length >= 16 && new TextDecoder('ascii').decode(bytes.subarray(0, 16)) === 'SQLite format 3\0';
          if (isSqlite && nativePath) {
            payload = { kind: 'client_db', fileName: file.name, filePath: nativePath };
          } else if (isGzip || isSqlite || isBinary) {
            payload = { kind: isSqlite ? 'client_db' : 'file', fileName: file.name, base64: bytesToBase64(bytes) };
          } else {
            payload = { kind: 'file', fileName: file.name, text: new TextDecoder('utf-8').decode(bytes) };
          }
        }
        const res = await api.importUniversalPayload(payload);
        await afterUniversalImport(res);
      } catch (err) {
        toast(`导入 ${file.name} 失败：${err.message || err}`, 'err');
      }
    }
  }

  function isExternalFileDrag(e) {
    if (S.draggingOp) return false;
    const types = e && e.dataTransfer && e.dataTransfer.types;
    return Boolean(types && Array.from(types).includes('Files'));
  }

  function bindUniversalImportAndDragDrop() {
    const modal = $('import-modal');
    const overlay = $('drop-overlay');
    const openModal = () => { modal.classList.remove('hidden'); $('modal-import-result').classList.add('hidden'); };
    const closeModal = () => modal.classList.add('hidden');

    $('btn-open-import').addEventListener('click', openModal);
    $('btn-close-import-modal').addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

    $('btn-modal-file-pick').addEventListener('click', async () => {
      if (!api) return;
      try {
        const res = await api.openImportDialog();
        await afterUniversalImport(res);
      } catch (err) {
        showImportFeedback(err.message || err, true);
      }
    });

    $('btn-modal-paste-import').addEventListener('click', async () => {
      if (!api) return;
      const text = $('modal-paste-text').value.trim();
      if (!text) { toast('请先粘贴内容', 'warn'); return; }
      try {
        const res = await api.importUniversalPayload({
          kind: 'paste',
          fileName: $('modal-paste-filename').value.trim() || 'clipboard.json',
          text,
        });
        await afterUniversalImport(res);
      } catch (err) {
        showImportFeedback(err.message || err, true);
      }
    });
    $('btn-modal-paste-clear').addEventListener('click', () => {
      $('modal-paste-text').value = '';
      $('modal-import-result').classList.add('hidden');
    });

    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      dragDepth++;
      overlay.classList.remove('hidden');
    });
    window.addEventListener('dragover', (e) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
    });
    window.addEventListener('dragleave', (e) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) overlay.classList.add('hidden');
    });
    window.addEventListener('drop', async (e) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      dragDepth = 0;
      overlay.classList.add('hidden');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        await handleDroppedFiles(e.dataTransfer.files);
      }
    });

    const dz = $('modal-dropzone');
    dz.addEventListener('dragover', (e) => { if (!isExternalFileDrag(e)) return; e.preventDefault(); dz.classList.add('dragover'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
    dz.addEventListener('drop', async (e) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepth = 0;
      overlay.classList.add('hidden');
      dz.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        await handleDroppedFiles(e.dataTransfer.files);
      }
    });
  }

  // ==================== Stage & Playbook Loading ====================
  async function loadCatalogs() {
    if (!api) return;
    const [stagesRes, seasonsRes, opsRes, presetsRes, pbsRes] = await Promise.all([
      api.listStages().catch(() => []),
      api.listCrisisSeasons().catch(() => []),
      api.listOperators({}).catch(() => []),
      api.listPresets().catch(() => []),
      api.listPlaybooks().catch(() => []),
    ]);
    S.stages = normalizeList(stagesRes, 'stages');
    S.crisisSeasons = normalizeList(seasonsRes, 'seasons');
    S.operatorsList = normalizeList(opsRes, 'operators');
    S.operatorSummaryMap = new Map(S.operatorsList.map((o) => [o.charId, o]));
    S.presets = normalizeList(presetsRes, 'presets');
    S.playbooksList = normalizeList(pbsRes, 'playbooks');

    const stageSel = $('stage-select');
    stageSel.innerHTML = S.stages.map((st) => {
      const cleanName = formatSeasonNameZh(st.name || st.stageId, st.stageId);
      const codePart = st.code && !/^level_/i.test(st.code) ? `${st.code} ` : '';
      const label = `${st.isCrisis ? '★ ' : ''}${codePart}${cleanName}`;
      return `<option value="${esc(st.stageId)}">${esc(label)}</option>`;
    }).join('');

    const seasonSel = $('crisis-season-select');
    seasonSel.innerHTML = S.crisisSeasons.map((cs) => `<option value="${esc(cs.seasonId)}">${esc(formatSeasonNameZh(cs.nameZh, cs.seasonId))}</option>`).join('');
    if (!S.activeSeasonId && S.crisisSeasons.length) S.activeSeasonId = S.crisisSeasons[S.crisisSeasons.length - 1].seasonId;
    if (S.activeSeasonId) seasonSel.value = S.activeSeasonId;

    const pbSel = $('playbook-select');
    const pbItems = [{ id: 'default', name: '内置危机示例轴' }].concat(S.playbooksList.filter((p) => p.id !== 'default'));
    pbSel.innerHTML = pbItems.map((p) => `<option value="${esc(p.id)}">${esc(p.name || p.id)}</option>`).join('');
  }

  async function selectStage(stageId, syncPlaybook) {
    if (!stageId) return;
    $('stage-select').value = stageId;
    if (api) {
      try { S.stageBundle = await api.getStageBundle(stageId); } catch (err) { console.warn('getStageBundle failed', stageId, err); }
    }
    const matchSeason = S.crisisSeasons.find((cs) => cs.stageId === stageId || (Array.isArray(cs.stageIds) && cs.stageIds.includes(stageId)));
    if (matchSeason) {
      S.activeSeasonId = matchSeason.seasonId;
      $('crisis-season-select').value = matchSeason.seasonId;
      S.activeRuneIds.clear();
    }
    if (syncPlaybook && S.playbook) {
      S.playbook.stage = Object.assign({}, S.playbook.stage || {}, {
        stageId,
        options: Object.assign({}, (S.playbook.stage && S.playbook.stage.options) || {}, {
          moveMultiplier: (S.stageBundle && S.stageBundle.moveMultiplier) || 0.5,
        }),
      });
    }
    S.mapSelectedTile = null;
    closeMapPopover();
    renderCrisisRuneList();
    renderEffectiveEnemiesList();
    await renderCockpitMap();
    if (syncPlaybook) await runSimulation();
  }

  async function loadPlaybookById(id) {
    if (!api) return;
    try {
      const pb = await api.loadPlaybook(id || 'default');
      if (!pb) return;
      // Preserve saved runes BEFORE selectStage() clears S.activeRuneIds and syncs back to S.playbook
      const pbRunes = (pb.stage && Array.isArray(pb.stage.runes)) ? pb.stage.runes.slice() : [];
      S.playbook = pb;
      $('playbook-name-input').value = pb.name || '';
      const pbSel = $('playbook-select');
      if (pbSel) {
        const targetVal = id || pb.id || 'default';
        if (!Array.from(pbSel.options).some((o) => o.value === targetVal)) {
          const opt = document.createElement('option');
          opt.value = targetVal;
          opt.textContent = pb.name || targetVal;
          pbSel.appendChild(opt);
        }
        pbSel.value = targetVal;
      }
      const stageId = (pb.stage && pb.stage.stageId) || (S.stages[0] && S.stages[0].stageId);
      if (stageId) await selectStage(stageId, false);

      if (pbRunes.length) {
        const avail = getActiveSeasonRunes();
        for (const pr of pbRunes) {
          const hit = avail.find((a) => a.runeId === pr.runeId || (pr.shortId && a.shortId === pr.shortId));
          if (hit) S.activeRuneIds.add(hit.runeId);
        }
        renderCrisisRuneList();
        renderEffectiveEnemiesList();
        await renderCockpitMap();
      }
      if (Array.isArray(pb.windupFrames) && pb.windupFrames.length && !S.windupRecords.length) {
        S.windupRecords = pb.windupFrames.slice();
        renderWindupTable();
      }

      const ops = playbookOps();
      await Promise.all(ops.map(async (op) => {
        if (!op.direction) op.direction = (op.tile && Number(op.tile[0]) >= 6) ? 'LEFT' : 'RIGHT';
        await ensureOperatorBundle(op.charId || op.presetId);
        await resolveUnitStats(op);
      }));

      const spotlightOp = ops.find((o) => o.charId === 'char_2025_shu') || ops.find((o) => o.charId === 'char_4056_titi') || ops[0];
      S.selectedUnitId = spotlightOp ? spotlightOp.unitId : null;
      S.mapRangeOpId = spotlightOp ? (spotlightOp.charId || spotlightOp.unitId) : null;
      S.mapSelectedTile = spotlightOp && Array.isArray(spotlightOp.tile) ? { col: spotlightOp.tile[0], row: spotlightOp.tile[1] } : null;
      S.mapDirection = (spotlightOp && spotlightOp.direction) || 'LEFT';
      S.selectedActionId = (pb.actions && pb.actions[0]) ? pb.actions[0].id : null;

      renderSquadList();
      renderActionListMini();
      if (S.selectedActionId) selectActionForEdit(S.selectedActionId);
      if (S.selectedUnitId) renderOperatorInspector(S.selectedUnitId);

      const sim = await runSimulation();
      const livelyFrame = pickDefaultPlayheadFrame(pb, sim);
      setPlayheadFrame(livelyFrame);
      if (S.timelineCanvas) S.timelineCanvas.fitToPlaybook();
    } catch (err) {
      toast(`加载轴失败：${err.message || err}`, 'err');
    }
  }

  // ==================== HUD Write-Back Handling ====================
  async function handleHudWriteBack(evt) {
    if (!evt) return;
    const evtKind = evt.kind || evt.type;
    if (evtKind === 'write-back-nodes') {
      const edits = Array.isArray(evt.edits) ? evt.edits : (Array.isArray(evt.payload) ? evt.payload : []);
      let applied = 0;
      const actions = (S.playbook && S.playbook.actions) || [];
      if (edits.length) pushUndoSnapshot('悬浮窗微调回写');
      for (const edit of edits) {
        const act = actions.find((a) => a.id === edit.id) || actions.find((a) => edit.label && edit.label.includes(opDisplayName(a.unitId)));
        if (act) {
          act.intent = { kind: 'FIXED_FRAME', frame: Math.max(0, Math.round(Number(edit.frame))) };
          applied++;
        }
      }
      if (applied > 0) {
        await runSimulation();
        renderActionListMini();
        toast(`悬浮窗已回写 ${applied} 个微调节点`, 'ok');
      }
    } else if (evtKind === 'shift-offset') {
      const p = evt.payload || {};
      if (p.reset) toast('悬浮窗已复位延迟校准（0帧）', 'ok');
      else if (Number(p.delta)) toast(`悬浮窗已按实战延迟顺延后续停帧点（${Number(p.delta) > 0 ? '+' : ''}${Math.round(Number(p.delta))}帧）`, 'ok');
    } else if (evtKind === 'windup-commit' || evtKind === 'recorder-commit') {
      const rec = evt.record || evt.windupEntry || evt.payload;
      if (Array.isArray(evt.windupFrames) && evt.windupFrames.length) {
        S.windupRecords = evt.windupFrames.slice();
        renderWindupTable();
      } else if (rec && Number.isFinite(Number(rec.windupFrames))) {
        S.windupRecords.unshift({
          charId: rec.charId || S.selectedUnitId || 'unknown',
          skillId: rec.skillId || null,
          windupFrames: Math.round(Number(rec.windupFrames)),
          baselineAspd: Number(rec.baselineAspd || 100),
          recordedAt: rec.recordedAt || new Date().toISOString(),
        });
        renderWindupTable();
      }
      if (rec && Number.isFinite(Number(rec.windupFrames))) {
        const cid = rec.charId || S.selectedUnitId;
        const op = playbookOps().find((o) => o.charId === cid || o.unitId === cid);
        if (op) {
          op.windupFrames = Math.round(Number(rec.windupFrames));
          op.baselineAspd = Number(rec.baselineAspd || 100);
          await runSimulation();
        }
        toast(`已录抬手：${opDisplayName(cid)} ${Math.round(Number(rec.windupFrames))}帧`, 'ok');
      }
    }
  }

  // ==================== Keyboard Shortcuts ====================
  async function nudgeSelectedAction(delta) {
    if (!S.selectedActionId || !S.playbook) return;
    const a = (S.playbook.actions || []).find((x) => x.id === S.selectedActionId);
    if (!a) return;
    pushUndoSnapshot(`微调 ${opDisplayName(a.unitId)} ${delta > 0 ? '+' : ''}${delta}帧`);
    a.intent = a.intent || { kind: 'FIXED_FRAME', frame: 0 };
    const k = a.intent.kind || 'FIXED_FRAME';
    if (k === 'FIXED_FRAME') {
      a.intent.frame = Math.max(0, Math.round(Number(a.intent.frame || 0) + delta));
    } else if (k === 'CHAIN_AFTER_SPAN' || k === 'RETREAT_AFTER_SKILL') {
      a.intent.offsetFrames = Math.round(Number(a.intent.offsetFrames || 0) + delta);
    } else {
      const curF = ((S.simResult && S.simResult.compiledTimeline) || []).find((ev) => ev.actionId === a.id);
      const base = a.intent.notBefore != null ? Number(a.intent.notBefore) : (curF ? Number(curF.frame) : 0);
      a.intent.notBefore = Math.max(0, Math.round(base + delta));
    }
    await runSimulation();
    renderActionListMini();
    selectActionForEdit(a.id);
    toast(`${opDisplayName(a.unitId)} ${ACTION_ZH[a.action] || a.action} ${delta > 0 ? '+' : ''}${delta}帧`, 'ok');
  }

  function jumpToAdjacentAction(dir) {
    const tl = ((S.simResult && S.simResult.compiledTimeline) || [])
      .filter((ev) => ev.actionId && (ev.action === 'deploy' || ev.action === 'skill' || ev.action === 'retreat' || ev.action === 'cancel_skill'))
      .sort((a, b) => a.frame - b.frame);
    if (!tl.length) return;
    const curF = Math.round(S.playheadFrame);
    const target = dir > 0
      ? (tl.find((ev) => ev.frame > curF) || tl[0])
      : ([...tl].reverse().find((ev) => ev.frame < curF) || tl[tl.length - 1]);
    if (!target) return;
    setPlaying(false);
    setPlayheadFrame(target.frame);
    selectActionForEdit(target.actionId);
  }

  function bindKeyboardShortcuts() {
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        $('import-modal').classList.add('hidden');
        closeMapPopover();
        hideFloatingTooltip();
        return;
      }
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        const saveBtn = $('btn-save-playbook');
        if (saveBtn) saveBtn.click();
        return;
      }
      const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (S.activeTab !== 'cockpit') return;

      if (ctrl && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undoPlaybook();
        return;
      }
      if (ctrl && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
        e.preventDefault();
        redoPlaybook();
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        setPlaying(!S.isPlaying);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPlaying(false);
        setPlayheadFrame(S.playheadFrame - (e.shiftKey ? 15 : 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPlaying(false);
        setPlayheadFrame(S.playheadFrame + (e.shiftKey ? 15 : 1));
      } else if (e.key === '[') {
        e.preventDefault();
        jumpToAdjacentAction(-1);
      } else if (e.key === ']') {
        e.preventDefault();
        jumpToAdjacentAction(1);
      } else if (e.key === 'q' || e.key === 'Q') {
        e.preventDefault();
        nudgeSelectedAction(e.shiftKey ? -5 : -1);
      } else if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        nudgeSelectedAction(e.shiftKey ? 5 : 1);
      } else if (e.key === 'p' || e.key === 'P') {
        if (!S.selectedActionId || !S.playbook) return;
        const a = (S.playbook.actions || []).find((x) => x.id === S.selectedActionId);
        if (!a) return;
        e.preventDefault();
        pushUndoSnapshot('切换停帧点');
        a.autoPause = !a.autoPause;
        renderActionListMini();
        if (S.timelineCanvas) S.timelineCanvas.dirty = true;
        selectActionForEdit(a.id);
        toast(`${opDisplayName(a.unitId)} ${ACTION_ZH[a.action] || a.action}：${a.autoPause ? '已开启自动停帧' : '已取消停帧'}`, 'ok');
      }
    });
  }

  // ==================== Boot & Global Wiring ====================
  async function boot() {
    bindGlobalIconImageHandlers();

    S.timelineCanvas = new window.MujicaTimelineCanvas($('timeline-canvas'), {
      onScrubPlayhead: (frame) => {
        if (S.isPlaying) setPlaying(false);
        setPlayheadFrame(frame, { fromTimeline: true });
      },
      onDragAction: handleTimelineActionDrag,
      onSelectAction: (actionId, unitId) => {
        if (unitId) selectOperator(unitId, false);
        if (actionId) selectActionForEdit(actionId);
      },
      onEditAction: (actionId, unitId) => {
        if (unitId) selectOperator(unitId, false);
        if (actionId) {
          selectActionForEdit(actionId);
          setRightPaneOpen(true, 'inspector', 'action');
        }
      },
      onSelectUnit: (unitId) => selectOperator(unitId, false),
      onZoomChange: (val) => { $('tl-zoom').value = String(val); $('tl-zoom-val').textContent = String(val); },
    });

    S.tacticalMap = new window.MujicaTacticalMap($('tactical-map-canvas'), {
      onClickEmpty: closeMapPopover,
      onLinesChange: (cnt) => {
        const clr = $('btn-map-clear-lines');
        if (clr) clr.classList.toggle('hidden', cnt === 0);
      },
      onPinEnemy: (enemy) => {
        if (!enemy) return;
        const rTxt = Number(enemy.rangeRadius || 0) > 0 ? `${Number(enemy.rangeRadius).toFixed(1)}格` : '近战';
        toast(`锁定敌方射程：${enemy.name || enemy.enemyId} (${rTxt})`, 'ok');
      },
      onSelectTile: async (col, row, tileInfo, isForbid, marker, screenRect) => {
        S.mapSelectedTile = { col, row };
        if (marker && marker.unitId) {
          S.selectedUnitId = marker.unitId;
          S.mapRangeOpId = marker.charId || marker.unitId;
          S.mapDirection = marker.direction || S.mapDirection || 'RIGHT';
          document.querySelectorAll('.squad-row').forEach((c) => c.classList.toggle('selected', c.dataset.unitId === marker.unitId));
          if (S.timelineCanvas) S.timelineCanvas.setSelection(S.selectedActionId, marker.unitId);
          await renderCockpitMap();
          openMapPopover(marker.unitId, screenRect);
        } else {
          closeMapPopover();
          await renderCockpitMap();
        }
        const bt = tileInfo ? (tileInfo.buildableType || 'NONE') : 'NONE';
        const tileInfoEl = $('map-tile-info');
        tileInfoEl.textContent = `(${col},${row}) · ${TILE_BUILD_ZH[bt] || bt}${isForbid ? ' · 禁格×' : ''}${marker ? ` · ${marker.nameZh}` : ''}`;
        tileInfoEl.classList.remove('hidden');
      },
    });

    // Rail Navigation
    document.querySelectorAll('.rail-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Timeline Zoom & Reset
    $('tl-zoom').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('tl-zoom-val').textContent = String(v);
      S.timelineCanvas.setZoom(v);
    });
    $('btn-tl-reset').addEventListener('click', () => S.timelineCanvas.resetView());
    const undoBtn = $('btn-undo-pb');
    if (undoBtn) undoBtn.addEventListener('click', undoPlaybook);
    const stabBtn = $('btn-stability-check');
    if (stabBtn) stabBtn.addEventListener('click', runOneClickStabilityCheck);
    const copyAxisBtn = $('btn-copy-text-axis');
    if (copyAxisBtn) copyAxisBtn.addEventListener('click', copyCnTextAxis);

    // Topbar Stage, Title, PRTS.Map & Save
    $('stage-select').addEventListener('change', (e) => selectStage(e.target.value, true));
    $('btn-prts-map').addEventListener('click', () => {
      const sid = $('stage-select').value || (S.playbook && S.playbook.stage && S.playbook.stage.stageId) || '';
      const url = sid ? `https://map.ark-nights.com/map/${encodeURIComponent(sid)}` : 'https://map.ark-nights.com/';
      if (api) api.openExternalUrl(url);
      else window.open(url, '_blank');
    });
    $('playbook-select').addEventListener('change', (e) => loadPlaybookById(e.target.value));
    $('playbook-name-input').addEventListener('input', (e) => {
      if (S.playbook) S.playbook.name = e.target.value;
    });
    $('btn-save-playbook').addEventListener('click', async () => {
      if (!api || !S.playbook) { toast('非桌面端无法持久化保存', 'warn'); return; }
      S.playbook.name = $('playbook-name-input').value.trim() || S.playbook.name || '未命名课题轴';
      try {
        await api.savePlaybook(S.playbook);
        toast(`已保存轴「${S.playbook.name}」`, 'ok');
        await loadCatalogs();
      } catch (err) {
        toast(`保存失败：${err.message || err}`, 'err');
      }
    });

    bindOperatorSearch();
    bindMapPopover();
    bindMapDragDrop();
    bindCockpitSplitter();
    bindActionEditor();
    bindCockpitMapAndRunes();
    bindRosterTab();
    bindRuntimeTab();
    bindUniversalImportAndDragDrop();
    bindKeyboardShortcuts();

    const searchParams = new URLSearchParams(window.location.search);
    const queryTab = searchParams.get('tab');
    const queryPlaybook = searchParams.get('playbook');

    if (!api) {
      $('readonly-banner').classList.remove('hidden');
      $('db-badge').textContent = '只读预览模式';
      const { demoPlaybook, demoSim } = makeOfflineDemoState();
      S.playbook = demoPlaybook;
      S.simResult = demoSim;
      $('playbook-name-input').value = demoPlaybook.name;
      renderSquadList();
      renderActionListMini();
      updateTimelineMetrics();
      renderDiagnostics();
      S.timelineCanvas.setData({ playbook: demoPlaybook, skillIdByUnit: buildSkillIdMap(), simResult: demoSim, waveAnchors: [] });
      setPlayheadFrame(960);
      if (queryTab) switchTab(queryTab);
      return;
    }

    try {
      api.onRuntimeTick(applyRuntimeTick);
      api.onRuntimeStatus(applyRuntimeStatus);
      api.onHudWriteBack(handleHudWriteBack);
    } catch (err) {
      console.warn('IPC event subscribe failed', err);
    }

    try {
      const info = await api.getAppInfo();
      S.appInfo = info;
      const ver = (info && (info.dbVersion || info.version)) || '80.4.0';
      const opCnt = (info && info.counts && info.counts.operators) || 473;
      const badgeStr = `v${ver} · ${opCnt}干员`;
      $('db-badge').textContent = badgeStr;
      $('rail-brand-tip').title = `Mujica CC Studio (${badgeStr})`;
      if (info && info.prtsLicense) {
        $('foot-license').title = `${info.prtsLicense} · 仅限攻略组内部非商业使用`;
      }
    } catch (_) {
      $('db-badge').textContent = '离线战术库';
    }

    await loadCatalogs();
    await loadPlaybookById(queryPlaybook || 'default');
    await refreshAccountsList();
    await refreshRuntimeStatus();

    if (queryTab === 'cockpit-ranges' || queryTab === 'dimmo-ranges') {
      switchTab('cockpit');
      S.mapShowEnemyRanges = true;
      const erBtn = $('btn-map-enemy-ranges');
      if (erBtn) erBtn.classList.add('warn-active');
      if (queryTab === 'cockpit-ranges') {
        const avail = getActiveSeasonRunes();
        const lockRune = avail.find((r) => r.shortId === 'enemy_lock_2');
        if (lockRune) S.activeRuneIds.add(lockRune.runeId);
      }
      renderCrisisRuneList();
      renderEffectiveEnemiesList();
      await renderCockpitMap();
      if (S.tacticalMap) {
        S.tacticalMap.setShowAllEnemyRanges(true);
        S.tacticalMap.userLines = queryTab === 'dimmo-ranges'
          ? [{ c0: 10.0, r0: 6.0, c1: 6.0, r1: 4.0, color: '#fbbf24' }]
          : [{ c0: 10.6, r0: 4.0, c1: 6.1, r1: 4.0, color: '#fbbf24' }];
        const clearBtn = $('btn-map-clear-lines');
        if (clearBtn) clearBtn.classList.remove('hidden');
        S.tacticalMap.draw();
      }
      if (queryTab === 'dimmo-ranges') {
        setPlayheadFrame(1250);
        const inspectId = S.playbook && S.playbook.operators && S.playbook.operators[0]
          ? (S.playbook.operators.find((o) => o.charId === 'char_1042_phatm2') || S.playbook.operators[0]).unitId
          : null;
        if (inspectId) await renderOperatorInspector(inspectId);
        setRightPaneOpen(true, 'inspector', 'operator');
      } else {
        setRightPaneOpen(true, 'runes');
      }
    } else if (queryTab) {
      switchTab(queryTab);
      if (queryTab === 'roster') {
        await runDowngradeProbe();
        if (S.accounts.length) await runRosterMatch();
      } else if (queryTab === 'runtime') {
        await runSandboxMethod('getBattlefieldSnapshot');
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
}());
