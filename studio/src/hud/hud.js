/* Mujica v3 Dual-Mode HUD renderer:
 *   Mode 1 (DEFAULT): 「下一动大卡」Focus Spotlight — hero portrait + real skill icon +
 *                     animated SVG countdown ring + live 12×8 mini-map tile locator + 3 upcoming chips.
 *   Mode 2 (1-Click): 「横轴微调」Compact Strip — dual-track canvas ribbon with real 18×18 skill icons,
 *                     magnet follow, pre-alert chime, windup recorder strip, live node nudge & write-back.
 * Bridged mode: window.mujicaHud (hud_preload.cjs). Standalone / ?demo=1: built-in preview timeline. */
(function () {
  'use strict';

  const bridge = window.mujicaHud || null;
  const query = new URLSearchParams(location.search);
  const DEMO = !bridge || query.has('demo');
  const FPS = 30;
  const MIN_PAUSE_GAP = 5;
  const FINAL_URGENT_FRAMES = 10;
  const TRACK_HEADER_W = 68;
  const RING_RADIUS = 29;
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
  const PAUSE_ADVICE = '建议配合划火柴/AFA过帧';

  const C = {
    bg: '#0a0e14',
    cyan: '#38bdf8',
    emerald: '#34d399',
    amber: '#fbbf24',
    crimson: '#f43f5e',
    slate: '#94a3b8',
    ink: '#f1f5f9',
    ink2: '#94a3b8',
    ink3: '#64748b',
    line: 'rgba(255,255,255,0.08)',
  };

  const ACTION_STYLE = {
    deploy: { text: '#7dd3fc', bg: 'rgba(56,189,248,0.18)', border: 'rgba(56,189,248,0.46)', accent: '#38bdf8', mini: '下', glyph: '⬇ 下', label: '部署' },
    skill: { text: '#6ee7b7', bg: 'rgba(52,211,153,0.18)', border: 'rgba(52,211,153,0.46)', accent: '#34d399', mini: '技', glyph: '★ 技', label: '技能' },
    cancel_skill: { text: '#fde68a', bg: 'rgba(251,191,36,0.18)', border: 'rgba(251,191,36,0.50)', accent: '#fbbf24', mini: '关', glyph: '⏹ 关', label: '关技' },
    retreat: { text: '#cbd5e1', bg: 'rgba(148,163,184,0.18)', border: 'rgba(148,163,184,0.42)', accent: '#94a3b8', mini: '撤', glyph: '↩ 撤', label: '撤退' },
  };

  const DIR_ARROW = { RIGHT: '→', LEFT: '←', UP: '↑', DOWN: '↓' };

  // Helpful fallback maps when imported nodes lack explicit charId or skillId
  const NAME_TO_CHAR_ID = {
    桃金娘: 'char_151_myrtle',
    风笛: 'char_222_bpipe',
    缇缇: 'char_4056_titi',
    酒神: 'char_1042_phatm2',
    司霆惊蛰: 'char_1043_leizi2',
    惊蛰: 'char_1043_leizi2',
    黍: 'char_2025_shu',
    余: 'char_2026_yu',
    维什戴尔: 'char_1035_wisdel',
    逻各斯: 'char_4133_logos',
    玛恩纳: 'char_4064_mlynar',
    伊内丝: 'char_4087_ines',
    琴柳: 'char_479_sleach',
    铃兰: 'char_358_lisa',
    灵知: 'char_206_gnosis',
    缄默德克萨斯: 'char_1028_texas2',
    麒麟R夜刀: 'char_1029_yato2',
    凯尔希: 'char_003_kalts',
    多萝西: 'char_4048_doroth',
  };

  const SKILL_ID_FALLBACK = {
    'char_151_myrtle:1': 'skcom_assist_cost[2]',
    'char_151_myrtle:2': 'skchr_myrtle_2',
    'char_222_bpipe:2': 'skchr_bpipe_2',
    'char_222_bpipe:3': 'skchr_bpipe_3',
    'char_4056_titi:1': 'skchr_titi_1',
    'char_4056_titi:2': 'skchr_titi_2',
    'char_4056_titi:3': 'skchr_titi_3',
    'char_1042_phatm2:1': 'skchr_phatm2_1',
    'char_1042_phatm2:2': 'skchr_phatm2_2',
    'char_1042_phatm2:3': 'skchr_phatm2_3',
    'char_1043_leizi2:1': 'skchr_leizi2_1',
    'char_1043_leizi2:2': 'skchr_leizi2_2',
    'char_1043_leizi2:3': 'skchr_leizi2_3',
    'char_2025_shu:1': 'skchr_shu_1',
    'char_2025_shu:2': 'skchr_shu_2',
    'char_2025_shu:3': 'skchr_shu_3',
    'char_2026_yu:1': 'skchr_yu_1',
    'char_2026_yu:2': 'skchr_yu_2',
    'char_2026_yu:3': 'skchr_yu_3',
    'char_1035_wisdel:1': 'skchr_wisdel_1',
    'char_1035_wisdel:2': 'skchr_wisdel_2',
    'char_1035_wisdel:3': 'skchr_wisdel_3',
    'char_4133_logos:1': 'skchr_logos_1',
    'char_4133_logos:2': 'skchr_logos_2',
    'char_4133_logos:3': 'skchr_logos_3',
    'char_4087_ines:1': 'skchr_ines_1',
    'char_4087_ines:2': 'skchr_ines_2',
    'char_4087_ines:3': 'skchr_ines_3',
    'char_4064_mlynar:3': 'skchr_mlynar_3',
  };

  const RARITY_FALLBACK = {
    char_151_myrtle: 4,
  };

  // Authentic 12×8 level_recalrune_02-04 tactical grid used for standalone/demo preview
  const DEMO_MAP_MINI = {
    width: 12,
    height: 8,
    grid: [
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [1, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4],
      [0, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 0],
      [0, 6, 1, 2, 3, 3, 3, 3, 3, 3, 3, 7],
      [0, 6, 1, 2, 3, 3, 3, 3, 3, 3, 3, 7],
      [0, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 0],
      [1, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    ],
    palette: [
      { buildableType: 'NONE', heightType: 'HIGHLAND', tileKey: 'tile_forbidden' },
      { buildableType: 'NONE', heightType: 'LOWLAND', tileKey: 'tile_start' },
      { buildableType: 'NONE', heightType: 'LOWLAND', tileKey: 'tile_floor' },
      { buildableType: 'MELEE', heightType: 'LOWLAND', tileKey: 'tile_road' },
      { buildableType: 'NONE', heightType: 'LOWLAND', tileKey: 'tile_end' },
      { buildableType: 'NONE', heightType: 'LOWLAND', tileKey: 'tile_telout' },
      { buildableType: 'RANGED', heightType: 'HIGHLAND', tileKey: 'tile_wall' },
      { buildableType: 'NONE', heightType: 'LOWLAND', tileKey: 'tile_telin' },
    ],
    forbiddenTiles: [[3, 5], [4, 5], [9, 2]],
  };

  const FONT = '"Bahnschrift","Segoe UI","Microsoft YaHei UI",sans-serif';
  const MONO = '"Cascadia Mono","JetBrains Mono","Consolas","Microsoft YaHei UI",monospace';

  function normMode(m) {
    return String(m || '').toLowerCase() === 'strip' ? 'strip' : 'spotlight';
  }

  // ------------------------------------------------------------------ state
  const S = {
    mode: normMode(query.get('mode') || 'spotlight'),
    fps: FPS,
    frame: 0,
    cost: null,
    title: '',
    ws: { connected: false, url: 'ws://127.0.0.1:2606' },
    adb: { connected: false, serial: null, instances: [] },
    magnetFollow: true,
    autoPauseArmed: true,
    soundEnabled: true,
    opacity: 0.92,
    clickThrough: false,
    preAlertFrames: 45,
    pauseLeadFrames: 1,
    reminderNodes: [],
    pauseNodes: [],
    mapMini: null,
    recorder: { state: 'idle', label: null, charId: null, skillId: null, baselineAspd: 100, skillTriggerFrame: null, effectHitFrame: null, windupFrames: null },
  };
  const V = {
    viewFrame: 0,
    zoom: 3.6,
    lastTickAt: performance.now(),
    lastPauseFiredAt: -1e9,
    selectedId: null,
    edits: new Map(), // id -> { id, track, originalFrame, frame, label }
    baseReminderFrames: new Map(), // original baseline frames for instant reset after delay alignment
    basePauseFrames: new Map(),
    totalShiftFrames: 0,
    flashes: new Map(), // pause id -> { at, kind: 'fired'|'debounced' }
    alerted: new Map(), // reminder id -> 'pre' | 'hit'
    demoFired: new Set(),
    lastDemoTrigger: null,
    hitboxes: [],
    panning: null,
    heroKey: '',
    queueSig: '',
    queueChipRefs: [],
    initialSizeSynced: false,
  };

  // Offline image caches (Canvas 60fps safe)
  const avatarCache = new Map();
  const skillCache = new Map();

  const $ = (id) => document.getElementById(id);
  const el = {
    hud: $('hud'), title: $('title'), ledWs: $('led-ws'), clock: $('clock'), frame: $('frame'), dp: $('dp'),
    ledAdb: $('led-adb'), ledAdbMini: $('led-adb-mini'), adbDotBtn: $('btn-adb-dot'),
    adbSelect: $('adb-select'), adbRefresh: $('btn-adb-refresh'),
    btnModeSpotlight: $('btn-mode-spotlight'), btnModeStrip: $('btn-mode-strip'),
    magnet: $('btn-magnet'), arm: $('chk-arm'), alignNow: $('btn-align-now'), alignReset: $('btn-align-reset'), sound: $('btn-sound'), soundWaves: $('ico-sound-waves'), opacity: $('rng-opacity'), opacityVal: $('opacity-val'),
    lock: $('btn-lock'), close: $('btn-close'),
    // Spotlight DOM
    spotlightView: $('spotlight-view'),
    spPortraitFrame: $('sp-portrait-frame'), spAvatar: $('sp-avatar'), spAvatarFb: $('sp-avatar-fb'),
    spActionEmblem: $('sp-action-emblem'), spSkillImg: $('sp-skill-img'), spActionVec: $('sp-action-vec'),
    spOpName: $('sp-op-name'), spActionBadge: $('sp-action-badge'),
    spPausePill: $('sp-pause-pill'), spTileChip: $('sp-tile-chip'), spCuePill: $('sp-cue-pill'),
    spRingWrap: $('sp-ring-wrap'), spRingFg: $('sp-ring-fg'),
    spCdMain: $('sp-cd-main'), spCdSub: $('sp-cd-sub'), spFrameHint: $('sp-frame-hint'),
    minimap: $('minimap'), spMapCoord: $('sp-map-coord'),
    spQueueRem: $('sp-queue-rem'), spQueueList: $('sp-queue-list'),
    // Strip DOM
    canvas: $('ribbon'), wrap: $('ribbon-wrap'),
    recAvatarWrap: $('rec-avatar-wrap'), recAvatar: $('rec-avatar'), recAvatarFb: $('rec-avatar-fb'),
    recSkillWrap: $('rec-skill-wrap'), recSkill: $('rec-skill'),
    recTarget: $('rec-target'), recTrigger: $('rec-trigger'), recEffect: $('rec-effect'), recCommit: $('rec-commit'), recStatus: $('rec-status'),
    selAvatarWrap: $('sel-avatar-wrap'), selAvatar: $('sel-avatar'), selAvatarFb: $('sel-avatar-fb'),
    selLabel: $('sel-label'), nudgeMinus: $('nudge-minus'), nudgePlus: $('nudge-plus'), writeback: $('btn-writeback'), editCount: $('edit-count'),
    testPause: $('btn-test-pause'), toast: $('toast'),
  };
  const ctx = el.canvas.getContext('2d');
  const mctx = el.minimap ? el.minimap.getContext('2d') : null;

  // Initialize SVG countdown ring dasharray cleanly via attribute (CSP-safe)
  if (el.spRingFg) {
    el.spRingFg.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(2));
    el.spRingFg.setAttribute('stroke-dashoffset', '0');
  }

  // ------------------------------------------------------------------ offline icon helpers
  function avatarUrl(charId) {
    if (!charId) return '';
    if (bridge && typeof bridge.getAvatarUrl === 'function') return bridge.getAvatarUrl(charId);
    return `mujica-asset://avatars/${encodeURIComponent(String(charId))}.webp`;
  }

  function skillIconUrl(skillId) {
    if (!skillId) return '';
    if (bridge && typeof bridge.getSkillIconUrl === 'function') return bridge.getSkillIconUrl(skillId);
    return `mujica-asset://skills/${encodeURIComponent(String(skillId))}.webp`;
  }

  function requestImmediateRedraw() {
    if (S.mode === 'strip' && W > 0 && H > 0) drawStripFrame();
  }

  function getCachedImage(cache, key, urlFn) {
    if (!key) return null;
    const k = String(key);
    let img = cache.get(k);
    if (!img) {
      img = new Image();
      img._hudState = 'loading';
      cache.set(k, img);
      img.onload = () => {
        img._hudState = img.naturalWidth > 0 ? 'loaded' : 'error';
        requestImmediateRedraw();
      };
      img.onerror = () => {
        img._hudState = 'error';
      };
      img.decoding = 'async';
      img.src = urlFn(k);
    }
    return img._hudState === 'loaded' ? img : null;
  }

  function getAvatarImage(charId) {
    return getCachedImage(avatarCache, charId, avatarUrl);
  }

  function getSkillIconImage(skillId) {
    return getCachedImage(skillCache, skillId, skillIconUrl);
  }

  function preloadAssets(nodes) {
    for (const n of (nodes || [])) {
      const meta = parseNodeMeta(n);
      if (meta.charId) getAvatarImage(meta.charId);
      if (meta.skillId) getSkillIconImage(meta.skillId);
    }
  }

  function monogramOf(name, charId) {
    const clean = String(name || '').trim();
    if (clean) return clean.length <= 2 ? clean : clean.slice(0, 2);
    if (charId) {
      const m = String(charId).match(/char_\d+_([a-z0-9]+)/i);
      if (m) return m[1].slice(0, 2).toUpperCase();
    }
    return 'OP';
  }

  function bindImageWithFallback(containerEl, imgEl, key, urlFn, loadedClass) {
    if (!containerEl || !imgEl) return;
    const k = key ? String(key) : '';
    if (!k) {
      containerEl.classList.remove(loadedClass);
      delete imgEl.dataset.assetKey;
      imgEl.removeAttribute('src');
      return;
    }
    if (imgEl.dataset.assetKey === k) {
      if (imgEl.complete && imgEl.naturalWidth > 0) containerEl.classList.add(loadedClass);
      return;
    }
    containerEl.classList.remove(loadedClass);
    imgEl.dataset.assetKey = k;
    imgEl.onload = () => {
      if (imgEl.dataset.assetKey === k && imgEl.naturalWidth > 0) containerEl.classList.add(loadedClass);
    };
    imgEl.onerror = () => {
      if (imgEl.dataset.assetKey === k) containerEl.classList.remove(loadedClass);
    };
    imgEl.src = urlFn(k);
    if (imgEl.complete && imgEl.naturalWidth > 0) containerEl.classList.add(loadedClass);
  }

  function setMiniAvatar(wrapEl, imgEl, fbEl, charId, name) {
    if (!wrapEl || !imgEl || !fbEl) return;
    const hasEntity = Boolean(charId || name);
    wrapEl.classList.toggle('empty', !hasEntity);
    fbEl.textContent = hasEntity ? monogramOf(name, charId) : '·';
    bindImageWithFallback(wrapEl, imgEl, charId, avatarUrl, 'has-img');
  }

  // ------------------------------------------------------------------ metadata & helpers
  const p2 = (n) => String(n).padStart(2, '0');
  function clock(frame, fps = S.fps || FPS) {
    if (!Number.isFinite(frame)) return '--:--.--';
    const f = Math.max(0, Math.round(frame));
    const s = Math.floor(f / fps);
    return `${p2(Math.floor(s / 60))}:${p2(s % 60)}.${p2(f % fps)}`;
  }
  function call(fn, ...args) {
    try { const r = fn && fn(...args); if (r && r.catch) r.catch((e) => toast(String(e.message || e), 'err')); return r; } catch (e) { toast(String(e.message || e), 'err'); return null; }
  }
  let toastTimer = null;
  function toast(text, kind = '') {
    el.toast.textContent = text;
    el.toast.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.className = 'toast'; }, 1800);
  }
  function pulse(cls) {
    el.hud.classList.remove(cls);
    void el.hud.offsetWidth;
    el.hud.classList.add(cls);
  }
  function normNodes(list, prefix) {
    return (list || []).filter((n) => n && Number.isFinite(Number(n.frame)))
      .map((n, i) => ({ ...n, id: n.id != null ? String(n.id) : `${prefix}-${i}-${n.frame}`, frame: Math.round(Number(n.frame)) }))
      .sort((a, b) => a.frame - b.frame);
  }
  function markAdjacent(nodes) {
    for (const n of nodes) n._adjacent = n.warning === 'ADJACENT_PAUSE_LT_5F';
    for (let i = 1; i < nodes.length; i += 1) {
      if (nodes[i].frame - nodes[i - 1].frame < MIN_PAUSE_GAP) { nodes[i]._adjacent = true; nodes[i - 1]._adjacent = true; }
    }
    return nodes;
  }
  function liveFrame() {
    if (!S.ws.connected) return S.frame;
    const ahead = ((performance.now() - V.lastTickAt) / 1000) * (S.fps || FPS);
    return S.frame + Math.min(ahead, 0.98);
  }
  function nodeById(id) {
    return S.reminderNodes.find((n) => n.id === id) || S.pauseNodes.find((n) => n.id === id) || null;
  }

  function extractShortName(rawLabel, explicitName) {
    if (explicitName && String(explicitName).trim()) {
      const s = String(explicitName).trim();
      return s.length > 4 ? s.slice(0, 4) : s;
    }
    const lbl = String(rawLabel || '').trim();
    if (!lbl) return '干员';
    let token = lbl.split(/[\s·(（]/)[0] || lbl;
    token = token.replace(/(S[123]|部署|技能|撤退|手动关|关闭|关技|落地前|前|预备)$/i, '').trim() || token;
    return token.length > 4 ? token.slice(0, 4) : token;
  }

  function inferCharIdFromText(text) {
    const s = String(text || '');
    for (const [k, cid] of Object.entries(NAME_TO_CHAR_ID)) {
      if (s.includes(k)) return cid;
    }
    return '';
  }

  function resolveCharId(node) {
    if (!node) return '';
    if (node.charId) return String(node.charId);
    if (node.sourceActionId) {
      const src = S.reminderNodes.find((r) => r.id === node.sourceActionId);
      if (src && src.charId) return String(src.charId);
    }
    return inferCharIdFromText(node.opName || node.operatorName || node.name || node.label);
  }

  function normalizeTile(tile) {
    if (!tile) return null;
    if (Array.isArray(tile) && tile.length >= 2) {
      const c = Number(tile[0]); const r = Number(tile[1]);
      if (Number.isFinite(c) && Number.isFinite(r)) return [Math.round(c), Math.round(r)];
    } else if (typeof tile === 'object' && tile.col != null && tile.row != null) {
      const c = Number(tile.col); const r = Number(tile.row);
      if (Number.isFinite(c) && Number.isFinite(r)) return [Math.round(c), Math.round(r)];
    }
    return null;
  }

  function parseNodeMeta(node) {
    const lbl = String((node && (node.label || node.name)) || '');
    const rawAction = String((node && node.action) || '').toLowerCase();
    const skillMatch = lbl.match(/S([123])/i) || lbl.match(/([123])技/);
    let skillNum = node && Number(node.skillIndex);
    if (!Number.isFinite(skillNum) || skillNum <= 0) {
      const slotStr = node && node.skillSlot ? String(node.skillSlot) : (skillMatch ? `${skillMatch[1]}技` : '');
      const m = slotStr.match(/(\d)/);
      skillNum = m ? Number(m[1]) : 0;
    }
    const normSlot = (raw) => {
      const s = String(raw || '').trim();
      const m = /^S([123])$/i.exec(s);
      return m ? `${m[1]}技` : s;
    };
    let skillSlot = node && node.skillSlot ? normSlot(node.skillSlot) : (skillNum > 0 ? `${skillNum}技` : '');
    if (!skillSlot && node && node.sourceActionId) {
      const src = S.reminderNodes.find((r) => r.id === node.sourceActionId);
      if (src) {
        const sm = String(src.label || '').match(/S([123])/i) || String(src.label || '').match(/([123])技/);
        skillSlot = normSlot(src.skillSlot) || (src.skillIndex ? `${src.skillIndex}技` : (sm ? `${sm[1]}技` : ''));
        if (!skillNum && skillSlot) {
          const m = skillSlot.match(/(\d)/);
          if (m) skillNum = Number(m[1]);
        }
      }
    }

    let kind = 'skill';
    if (rawAction === 'cancel_skill' || /手动关|关技|关闭/.test(lbl)) kind = 'cancel_skill';
    else if (rawAction === 'retreat' || /撤退/.test(lbl)) kind = 'retreat';
    else if (rawAction === 'deploy' || /部署|落地/.test(lbl)) kind = 'deploy';
    else if (rawAction === 'skill' || rawAction === 'auto_skill' || rawAction === 'skill_start' || skillSlot || /技能/.test(lbl)) kind = 'skill';
    else kind = 'deploy';

    const style = ACTION_STYLE[kind] || ACTION_STYLE.deploy;
    const tag = kind === 'skill' ? (skillSlot || '技能') : style.label;
    const miniTag = kind === 'skill' ? (skillSlot || '技') : style.mini;
    const opName = extractShortName(lbl, node && (node.opName || node.operatorName || node.name));
    const charId = resolveCharId(node);

    let skillId = (node && node.skillId) ? String(node.skillId) : '';
    if (!skillId && charId && skillNum > 0) {
      skillId = SKILL_ID_FALLBACK[`${charId}:${skillNum}`] || '';
    }
    if (!skillId && node && node.sourceActionId) {
      const src = S.reminderNodes.find((r) => r.id === node.sourceActionId);
      if (src && src.skillId) skillId = String(src.skillId);
    }

    const tile = normalizeTile(node && node.tile);
    const direction = String((node && node.direction) || 'RIGHT').toUpperCase();
    const rarity = Number(node && node.rarity) || RARITY_FALLBACK[charId] || 6;

    return { kind, style, tag, miniTag, opName, charId, skillId, skillIndex: skillNum || 1, tile, direction, rarity };
  }

  function isNodeAutoPaused(node) {
    if (!node) return false;
    if (node.autoPause) return true;
    return S.pauseNodes.some((p) => (p.sourceActionId && p.sourceActionId === node.id) || Math.abs(p.frame - node.frame) <= 2);
  }

  // ------------------------------------------------------------------ mode switching
  function applyMode(nextMode, { notifyMain = true } = {}) {
    const mode = normMode(nextMode);
    S.mode = mode;
    el.hud.classList.toggle('mode-spotlight', mode === 'spotlight');
    el.hud.classList.toggle('mode-strip', mode === 'strip');
    if (el.btnModeSpotlight) el.btnModeSpotlight.classList.toggle('active', mode === 'spotlight');
    if (el.btnModeStrip) el.btnModeStrip.classList.toggle('active', mode === 'strip');
    if (notifyMain && bridge && typeof bridge.setMode === 'function') {
      call(bridge.setMode, mode);
    }
    V.heroKey = '';
    V.queueSig = '';
    resize();
    requestAnimationFrame(() => resize());
  }

  // ------------------------------------------------------------------ audio (Web Audio chime)
  let audio = null;
  function ensureAudio() {
    if (!audio) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      audio = new AC();
    }
    if (audio.state === 'suspended') audio.resume().catch(() => {});
    return audio;
  }
  function chime(kind) {
    if (!S.soundEnabled) return;
    const ac = ensureAudio();
    if (!ac) return;
    const t0 = ac.currentTime;
    const tones = kind === 'hit' ? [[1318.5, 0], [1760, 0.09]] : [[880, 0]];
    for (const [freq, dt] of tones) {
      const osc = ac.createOscillator();
      const g = ac.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0 + dt);
      g.gain.setValueAtTime(0.0001, t0 + dt);
      g.gain.exponentialRampToValueAtTime(kind === 'hit' ? 0.22 : 0.12, t0 + dt + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.22);
      osc.connect(g).connect(ac.destination);
      osc.start(t0 + dt);
      osc.stop(t0 + dt + 0.25);
    }
  }
  window.addEventListener('pointerdown', () => ensureAudio(), { once: true });

  // ------------------------------------------------------------------ apply state
  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    if (next.reminderNodes) {
      S.reminderNodes = normNodes(next.reminderNodes, 'op');
      V.baseReminderFrames.clear();
      for (const n of S.reminderNodes) V.baseReminderFrames.set(n.id, n.frame);
    }
    if (next.pauseNodes) {
      S.pauseNodes = markAdjacent(normNodes(next.pauseNodes, 'pause'));
      V.basePauseFrames.clear();
      for (const n of S.pauseNodes) V.basePauseFrames.set(n.id, n.frame);
    }
    if (next.reminderNodes || next.pauseNodes) {
      V.totalShiftFrames = 0;
      renderAlignBadge();
    }
    if (next.mapMini !== undefined) S.mapMini = next.mapMini;
    for (const k of ['fps', 'title', 'magnetFollow', 'autoPauseArmed', 'opacity', 'clickThrough', 'preAlertFrames', 'pauseLeadFrames']) {
      if (next[k] !== undefined) S[k] = next[k];
    }
    if (next.ws) S.ws = { ...S.ws, ...next.ws };
    if (next.adb) S.adb = { ...S.adb, ...next.adb };
    if (next.recorder) S.recorder = { ...S.recorder, ...next.recorder };
    if (next.mode === 'spotlight' || next.mode === 'strip') {
      applyMode(next.mode, { notifyMain: false });
    }
    if (Number.isFinite(next.frame)) applyTick({ frame: next.frame, cost: next.cost });
    for (const e of V.edits.values()) { const n = nodeById(e.id); if (n) n.frame = e.frame; }

    // If opened by a legacy caller without initialMode, smoothly snap real window to Spotlight preset once.
    if (!V.initialSizeSynced && bridge && typeof bridge.setMode === 'function') {
      V.initialSizeSynced = true;
      if (S.mode === 'spotlight' && window.innerWidth > 760) {
        call(bridge.setMode, 'spotlight');
      }
    }

    preloadAssets(S.reminderNodes);
    preloadAssets(S.pauseNodes);
    if (S.recorder && S.recorder.charId) getAvatarImage(S.recorder.charId);
    if (S.recorder && S.recorder.skillId) getSkillIconImage(S.recorder.skillId);
    V.heroKey = '';
    V.queueSig = '';
    renderChrome();
  }

  function applyTick(t) {
    if (!t || !Number.isFinite(Number(t.frame))) return;
    const f = Math.round(Number(t.frame));
    if (f < S.frame - 2) { V.alerted.clear(); V.demoFired.clear(); V.lastDemoTrigger = null; }
    S.frame = f;
    if (t.cost !== undefined && t.cost !== null) S.cost = t.cost;
    if (t.fps) S.fps = t.fps;
    V.lastTickAt = performance.now();
    if (!DEMO || t.live) S.ws.connected = true;
    checkAlerts(f);
    if (DEMO) demoAutoPause(f);
    renderLive();
  }

  function onPauseFired(info) {
    const id = info && info.nodeId != null ? String(info.nodeId) : null;
    const now = performance.now();
    if (id) V.flashes.set(id, { at: now, kind: info.kind || 'fired' });
    if (!info || info.kind !== 'debounced') {
      V.lastPauseFiredAt = now;
      pulse('pause-flash');
      el.ledAdb.classList.add('flash');
      if (el.ledAdbMini) el.ledAdbMini.classList.add('flash');
      setTimeout(() => {
        el.ledAdb.classList.remove('flash');
        if (el.ledAdbMini) el.ledAdbMini.classList.remove('flash');
      }, 380);
    }
  }

  function checkAlerts(f) {
    const pre = S.preAlertFrames || 45;
    for (const n of S.reminderNodes) {
      const cd = n.frame - f;
      const st = V.alerted.get(n.id);
      if (cd <= 0 && cd > -3 && st !== 'hit') { V.alerted.set(n.id, 'hit'); chime('hit'); pulse('alert-pulse'); }
      else if (cd > 0 && cd <= pre && !st) { V.alerted.set(n.id, 'pre'); chime('pre'); }
    }
  }

  // ------------------------------------------------------------------ chrome (DOM) rendering
  function renderLive() {
    const f = S.frame;
    el.clock.textContent = clock(f);
    el.frame.textContent = `${f}帧`;
    el.dp.textContent = S.cost == null ? '--' : String(S.cost);
    el.ledWs.className = `led${S.ws.connected ? ' on' : ''}`;
  }

  function renderChrome() {
    renderLive();
    el.title.textContent = S.title || '—';
    const adbCls = `led${S.adb.connected ? ' on' : (S.adb.instances && S.adb.instances.length ? ' warn' : '')}`;
    el.ledAdb.className = adbCls;
    if (el.ledAdbMini) el.ledAdbMini.className = adbCls;
    if (el.adbDotBtn) {
      const serialText = S.adb.serial ? `MuMu 直连: ${S.adb.serial}${S.adb.connected ? ' (已连接)' : ' (待连接)'}` : 'MuMu 未连接 · 点击探测实例';
      el.adbDotBtn.title = serialText;
    }

    const list = S.adb.instances || [];
    const sig = JSON.stringify([list.map((i) => [i.serial, i.label, i.status]), S.adb.serial]);
    if (el.adbSelect.dataset.sig !== sig) {
      el.adbSelect.dataset.sig = sig;
      el.adbSelect.textContent = '';
      if (!list.length) {
        const o = document.createElement('option');
        o.textContent = '未检测到 MuMu 实例'; o.value = '';
        el.adbSelect.appendChild(o);
      }
      for (const inst of list) {
        const o = document.createElement('option');
        o.value = inst.serial;
        o.textContent = `${inst.label || inst.serial}${inst.status && inst.status !== 'device' ? ` · ${inst.status}` : ''}`;
        if (inst.serial === S.adb.serial) o.selected = true;
        el.adbSelect.appendChild(o);
      }
    }
    el.magnet.classList.toggle('on', !!S.magnetFollow);
    el.arm.checked = !!S.autoPauseArmed;
    const op = Math.round((S.opacity || 1) * 100);
    if (document.activeElement !== el.opacity) el.opacity.value = String(op);
    el.opacityVal.textContent = String(op);
    el.hud.classList.toggle('locked', !!S.clickThrough);
    el.lock.title = S.clickThrough ? '已锁定鼠标穿透 — 点击解锁' : '鼠标穿透锁定 (悬停控制条可临时操作)';
    renderRecorder();
    renderSelection();
  }

  function renderRecorder() {
    const r = S.recorder || {};
    const targetName = r.label || r.charId || '当前干员';
    const recCharId = r.charId || inferCharIdFromText(r.label);
    setMiniAvatar(el.recAvatarWrap, el.recAvatar, el.recAvatarFb, recCharId, extractShortName(targetName));
    if (el.recSkillWrap && el.recSkill) {
      if (r.skillId) {
        el.recSkillWrap.hidden = false;
        const url = skillIconUrl(r.skillId);
        if (el.recSkill.dataset.assetKey !== String(r.skillId)) {
          el.recSkill.dataset.assetKey = String(r.skillId);
          el.recSkill.onerror = () => { el.recSkillWrap.hidden = true; };
          el.recSkill.src = url;
        }
      } else {
        el.recSkillWrap.hidden = true;
      }
    }
    el.recTarget.textContent = targetName;
    const st = r.state || 'idle';
    el.recTrigger.className = `step${st === 'idle' ? ' current' : ' done'}`;
    el.recEffect.className = `step${st === 'armed' ? ' current' : (st === 'complete' ? ' done' : '')}`;
    el.recCommit.className = `step${st === 'complete' ? ' current' : ''}`;
    el.recEffect.disabled = st === 'idle';
    el.recCommit.disabled = st !== 'complete';
    if (st === 'idle') el.recStatus.textContent = `攻速 ${r.baselineAspd || 100}`;
    else if (st === 'armed') el.recStatus.textContent = `起手 ${r.skillTriggerFrame}帧 → 待生效`;
    else el.recStatus.textContent = `${r.windupFrames}帧 · 攻速${r.baselineAspd || 100}`;
  }

  function renderSelection() {
    const n = V.selectedId ? nodeById(V.selectedId) : null;
    const e = n ? V.edits.get(n.id) : null;
    el.selLabel.classList.toggle('active', !!n);
    if (n) {
      const meta = parseNodeMeta(n);
      setMiniAvatar(el.selAvatarWrap, el.selAvatar, el.selAvatarFb, meta.charId, meta.opName);
      const diff = e && e.frame !== e.originalFrame ? ` (${e.frame - e.originalFrame > 0 ? '+' : ''}${e.frame - e.originalFrame}帧)` : '';
      el.selLabel.textContent = `${meta.opName} ${meta.tag} · ${n.frame}帧${diff}`;
    } else {
      setMiniAvatar(el.selAvatarWrap, el.selAvatar, el.selAvatarFb, '', '');
      el.selLabel.textContent = '未选中节点';
    }
    const count = [...V.edits.values()].filter((x) => x.frame !== x.originalFrame).length;
    el.editCount.textContent = String(count);
    el.editCount.classList.toggle('zero', count === 0);
  }

  // ------------------------------------------------------------------ MODE 1: FOCUS SPOTLIGHT
  function pickSpotlightNodes(live) {
    const list = S.reminderNodes;
    if (!list.length) return { hero: null, upcoming: [], done: false, remaining: 0 };
    // Keep current hit spotlighted for 6 frames (~0.2s) so NOW! flash is clearly readable.
    const idx = list.findIndex((n) => n.frame >= live - 6);
    if (idx === -1) {
      return { hero: list[list.length - 1], upcoming: [], done: true, remaining: 0 };
    }
    return {
      hero: list[idx],
      upcoming: list.slice(idx + 1, idx + 4),
      done: false,
      remaining: Math.max(0, list.length - idx - 1),
    };
  }

  function renderSpotlight(live, now) {
    const { hero, upcoming, done, remaining } = pickSpotlightNodes(live);
    const fps = S.fps || FPS;
    const pre = S.preAlertFrames || 45;
    const pauseJustFired = (now - V.lastPauseFiredAt) < 1050;

    if (!hero) {
      if (V.heroKey !== 'empty') {
        V.heroKey = 'empty';
        el.spPortraitFrame.className = 'sp-portrait-frame state-done';
        el.spAvatarFb.textContent = '—';
        bindImageWithFallback(el.spPortraitFrame, el.spAvatar, '', avatarUrl, 'has-img');
        el.spActionEmblem.className = 'sp-action-emblem kind-deploy';
        bindImageWithFallback(el.spActionEmblem, el.spSkillImg, '', skillIconUrl, 'has-skill-img');
        el.spActionVec.textContent = '待命';
        el.spOpName.textContent = '等待轴';
        el.spActionBadge.textContent = '空闲';
        el.spActionBadge.className = 'sp-action-badge kind-retreat';
        el.spPausePill.hidden = true;
        el.spTileChip.textContent = '';
        if (el.spCuePill) { el.spCuePill.hidden = true; el.spCuePill.textContent = ''; }
        el.spFrameHint.textContent = '—帧';
        el.spMapCoord.textContent = '';
      }
      el.spRingWrap.className = 'sp-ring-wrap state-done';
      el.spRingFg.setAttribute('stroke-dashoffset', RING_CIRCUMFERENCE.toFixed(2));
      el.spCdMain.textContent = '待命';
      el.spCdSub.textContent = '0 节点';
      renderSpotlightQueue([], live, 0);
      drawMiniMap(null, null, live, now, false, false);
      return;
    }

    const meta = parseNodeMeta(hero);
    const cdFloat = hero.frame - live;
    const cd = Math.round(cdFloat);
    const isNow = !done && cd <= 0;
    const isUrgent = !done && cd <= FINAL_URGENT_FRAMES;
    const isPre = !done && cd > 0 && cd <= pre;
    const hasAutoPause = isNodeAutoPaused(hero);

    // 1. Update Hero Card DOM only when hero identity or metadata changes
    const heroCue = String(hero.cue || '').trim();
    const heroSig = `${hero.id}|${hero.frame}|${meta.charId}|${meta.skillId}|${meta.kind}|${meta.tag}|${heroCue}|${hasAutoPause}|${S.autoPauseArmed}|${done}`;
    if (V.heroKey !== heroSig) {
      V.heroKey = heroSig;
      el.spAvatarFb.textContent = monogramOf(meta.opName, meta.charId);
      bindImageWithFallback(el.spPortraitFrame, el.spAvatar, meta.charId, avatarUrl, 'has-img');

      el.spActionEmblem.className = `sp-action-emblem kind-${meta.kind}`;
      if (meta.kind === 'skill' && meta.skillId) {
        el.spActionVec.textContent = meta.tag;
        bindImageWithFallback(el.spActionEmblem, el.spSkillImg, meta.skillId, skillIconUrl, 'has-skill-img');
      } else {
        bindImageWithFallback(el.spActionEmblem, el.spSkillImg, '', skillIconUrl, 'has-skill-img');
        el.spActionVec.textContent = meta.style.glyph || meta.miniTag;
      }

      el.spOpName.textContent = meta.opName;
      el.spActionBadge.textContent = meta.tag;
      el.spActionBadge.className = `sp-action-badge kind-${meta.kind}`;
      el.spPausePill.hidden = !(hasAutoPause && S.autoPauseArmed);
      el.spTileChip.textContent = meta.tile
        ? `[${meta.tile[0]},${meta.tile[1]}] ${DIR_ARROW[meta.direction] || '→'}`
        : '';
      if (el.spCuePill) {
        el.spCuePill.hidden = !heroCue;
        el.spCuePill.textContent = heroCue ? `👁 ${heroCue}` : '';
        el.spCuePill.title = heroCue;
      }
      el.spFrameHint.textContent = `${hero.frame}帧`;
      el.spMapCoord.textContent = meta.tile ? `[${meta.tile[0]},${meta.tile[1]}] ${DIR_ARROW[meta.direction] || ''}`.trim() : '';
    }

    // Dynamic urgency frame classes (cheap single-class toggle)
    const rarityCls = `rarity-${Math.min(6, Math.max(4, meta.rarity || 6))}`;
    const stateCls = done ? 'state-done' : (isNow || pauseJustFired ? 'state-now' : (isPre ? 'state-pre' : ''));
    const hasImgCls = el.spPortraitFrame.classList.contains('has-img') ? ' has-img' : '';
    const nextFrameClass = `sp-portrait-frame ${rarityCls}${stateCls ? ` ${stateCls}` : ''}${hasImgCls}`;
    if (el.spPortraitFrame.className !== nextFrameClass) el.spPortraitFrame.className = nextFrameClass;
    if (!el.spPausePill.hidden) el.spPausePill.classList.toggle('fired', pauseJustFired);

    // 2. Animated Countdown Ring (60fps smooth stroke-dashoffset)
    const horizon = Math.max(90, pre * 2);
    let ringState = '';
    let remFrac = 0;
    if (pauseJustFired) {
      ringState = 'state-pause';
      remFrac = 1;
      el.spCdMain.textContent = '停帧!';
      el.spCdSub.textContent = '已触发';
    } else if (done) {
      ringState = 'state-done';
      remFrac = 0;
      el.spCdMain.textContent = '完成';
      el.spCdSub.textContent = '已结束';
    } else if (isNow) {
      ringState = 'state-now';
      remFrac = 1;
      el.spCdMain.textContent = '立刻!';
      el.spCdSub.textContent = '0.0秒';
    } else {
      ringState = isPre ? 'state-pre' : '';
      remFrac = Math.max(0.04, Math.min(1, cdFloat / horizon));
      el.spCdMain.textContent = `-${cd}帧`;
      el.spCdSub.textContent = `${(Math.max(0, cdFloat) / fps).toFixed(1)}秒`;
    }
    const nextRingWrapCls = `sp-ring-wrap${ringState ? ` ${ringState}` : ''}`;
    if (el.spRingWrap.className !== nextRingWrapCls) el.spRingWrap.className = nextRingWrapCls;
    const dashOffset = RING_CIRCUMFERENCE * (1 - remFrac);
    el.spRingFg.setAttribute('stroke-dashoffset', dashOffset.toFixed(2));

    // 3. Compact Upcoming Queue (3 chips)
    renderSpotlightQueue(upcoming, live, remaining);

    // 4. Live Mini-Map Tile Locator Canvas
    drawMiniMap(hero, meta, live, now, isPre || isUrgent, isNow || pauseJustFired);
  }

  function renderSpotlightQueue(upcoming, live, remaining) {
    el.spQueueRem.textContent = remaining > 0 ? `+${remaining}` : '';
    const sig = upcoming.map((n) => `${n.id}:${n.frame}:${n.skillId || ''}:${n.action || ''}`).join('|');
    if (V.queueSig !== sig) {
      V.queueSig = sig;
      V.queueChipRefs = [];
      el.spQueueList.textContent = '';
      if (!upcoming.length) {
        const empty = document.createElement('div');
        empty.className = 'sp-queue-empty';
        empty.textContent = '无后续动作';
        el.spQueueList.appendChild(empty);
        return;
      }
      for (const n of upcoming) {
        const meta = parseNodeMeta(n);
        const chip = document.createElement('div');
        chip.className = `sp-chip${isNodeAutoPaused(n) ? ' is-pause' : ''}`;
        chip.title = `${meta.opName} ${meta.tag} · ${n.frame}帧${meta.tile ? ` [${meta.tile[0]},${meta.tile[1]}]` : ''}`;

        const avWrap = document.createElement('div');
        avWrap.className = 'sp-chip-av-wrap';

        const avBox = document.createElement('div');
        avBox.className = 'sp-chip-av';
        const img = document.createElement('img');
        img.alt = '';
        const fb = document.createElement('span');
        fb.className = 'av-fb';
        fb.textContent = monogramOf(meta.opName, meta.charId);
        avBox.appendChild(img);
        avBox.appendChild(fb);
        bindImageWithFallback(avBox, img, meta.charId, avatarUrl, 'has-img');

        const pip = document.createElement('div');
        pip.className = `sp-chip-pip kind-${meta.kind}`;
        const pipTxt = document.createElement('span');
        pipTxt.textContent = meta.miniTag;
        if (meta.kind === 'skill' && meta.skillId) {
          const skImg = document.createElement('img');
          skImg.alt = '';
          pip.appendChild(skImg);
          pip.appendChild(pipTxt);
          bindImageWithFallback(pip, skImg, meta.skillId, skillIconUrl, 'has-img');
        } else {
          pip.appendChild(pipTxt);
        }

        avWrap.appendChild(avBox);
        avWrap.appendChild(pip);

        const info = document.createElement('div');
        info.className = 'sp-chip-info';
        const cdEl = document.createElement('div');
        cdEl.className = 'sp-chip-cd mono';
        const tagEl = document.createElement('div');
        tagEl.className = `sp-chip-tag kind-${meta.kind}`;
        tagEl.textContent = `${meta.opName} ${meta.tag}`;
        info.appendChild(cdEl);
        info.appendChild(tagEl);

        chip.appendChild(avWrap);
        chip.appendChild(info);
        chip.addEventListener('click', () => {
          V.selectedId = n.id;
          renderSelection();
          toast(`已选中 ${meta.opName} ${meta.tag} (F${n.frame}) · 切横轴可微调`);
        });
        el.spQueueList.appendChild(chip);
        V.queueChipRefs.push({ node: n, cdEl });
      }
    }

    const pre = S.preAlertFrames || 45;
    for (const ref of V.queueChipRefs) {
      const cd = Math.max(0, Math.round(ref.node.frame - live));
      ref.cdEl.textContent = `-${cd}帧`;
      ref.cdEl.classList.toggle('near', cd <= pre);
    }
  }

  // ------------------------------------------------------------------ MINI-MAP TILE LOCATOR
  let MW = 116; let MH = 78;
  function drawMiniMap(heroNode, heroMeta, live, now, isAmber, isCyanFlash) {
    if (!mctx || !el.minimap) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = el.minimap.getBoundingClientRect();
    const w = Math.max(80, Math.round(rect.width || 116));
    const h = Math.max(54, Math.round(rect.height || 78));
    if (MW !== w || MH !== h || el.minimap.width !== Math.round(w * dpr) || el.minimap.height !== Math.round(h * dpr)) {
      MW = w; MH = h;
      el.minimap.width = Math.round(w * dpr);
      el.minimap.height = Math.round(h * dpr);
    }

    mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    mctx.clearRect(0, 0, w, h);
    mctx.fillStyle = '#070b11';
    mctx.fillRect(0, 0, w, h);

    const mm = S.mapMini || (DEMO ? DEMO_MAP_MINI : null);
    const grid = mm && (Array.isArray(mm.grid) ? mm.grid : (Array.isArray(mm.map) ? mm.map : null));
    const palette = mm && (Array.isArray(mm.palette) ? mm.palette : (Array.isArray(mm.tiles) ? mm.tiles : []));
    const cols = mm && Number(mm.width) > 0 ? Number(mm.width) : (grid ? grid.reduce((a, r) => Math.max(a, Array.isArray(r) ? r.length : 0), 0) : 0);
    const rows = mm && Number(mm.height) > 0 ? Number(mm.height) : (grid ? grid.length : 0);

    if (!grid || !cols || !rows) {
      // Sleek fallback radar grid when no mapMini is available
      mctx.strokeStyle = 'rgba(56,189,248,0.14)';
      mctx.lineWidth = 1;
      for (let x = 14; x < w; x += 14) { mctx.beginPath(); mctx.moveTo(x + 0.5, 4); mctx.lineTo(x + 0.5, h - 4); mctx.stroke(); }
      for (let y = 14; y < h; y += 14) { mctx.beginPath(); mctx.moveTo(4, y + 0.5); mctx.lineTo(w - 4, y + 0.5); mctx.stroke(); }
      mctx.font = `600 9.5px ${FONT}`;
      mctx.fillStyle = C.ink3;
      mctx.textAlign = 'center';
      mctx.textBaseline = 'middle';
      mctx.fillText(heroMeta && heroMeta.tile ? `落位 [${heroMeta.tile[0]},${heroMeta.tile[1]}]` : '等待地图数据', w / 2, h / 2);
      mctx.textAlign = 'left';
      return;
    }

    const pad = 3;
    const cell = Math.min((w - pad * 2) / cols, (h - pad * 2) / rows);
    const gridW = cell * cols;
    const gridH = cell * rows;
    const ox = (w - gridW) / 2;
    const oy = (h - gridH) / 2;

    const forbidSet = new Set();
    for (const ft of (mm.forbiddenTiles || [])) {
      if (Array.isArray(ft) && ft.length >= 2) forbidSet.add(`${ft[0]},${ft[1]}`);
      else if (ft && ft.col != null && ft.row != null) forbidSet.add(`${ft.col},${ft.row}`);
    }

    // 1. Render 12×8 tactical terrain
    for (let r = 0; r < rows; r += 1) {
      const gy = rows - 1 - r;
      const gRow = grid[gy] || [];
      for (let c = 0; c < cols; c += 1) {
        const tile = palette[gRow[c]] || { tileKey: 'tile_forbidden', buildableType: 'NONE', heightType: 'HIGHLAND' };
        const key = String(tile.tileKey || '');
        const buildable = String(tile.buildableType || 'NONE').toUpperCase();
        const tx = ox + c * cell;
        const ty = oy + gy * cell;
        const tw = Math.max(1, cell - 0.9);
        const th = Math.max(1, cell - 0.9);

        let fill = '#0b1018';
        let hiTop = false;
        if (key === 'tile_start' || key === 'tile_flystart') {
          fill = 'rgba(225, 29, 72, 0.78)';
        } else if (key === 'tile_end') {
          fill = 'rgba(2, 132, 199, 0.82)';
        } else if (key === 'tile_hole') {
          fill = '#04060a';
        } else if (buildable === 'RANGED' || buildable === 'ALL') {
          fill = '#5c7394'; // bright raised silver-stone high ground
          hiTop = true;
        } else if (buildable === 'MELEE') {
          fill = '#151c27'; // deep dark recessed melee lane
        } else if (key === 'tile_telin' || key === 'tile_telout') {
          fill = '#4a3478';
        } else if (key === 'tile_road' || key === 'tile_floor') {
          fill = '#0e141f';
        }

        mctx.fillStyle = fill;
        mctx.fillRect(tx, ty, tw, th);
        if (hiTop && cell >= 6) {
          mctx.fillStyle = 'rgba(180, 206, 236, 0.55)';
          mctx.fillRect(tx, ty, tw, 1.5);
        }

        if (forbidSet.has(`${c},${r}`)) {
          mctx.fillStyle = 'rgba(244, 63, 94, 0.36)';
          mctx.fillRect(tx, ty, tw, th);
          mctx.strokeStyle = '#fb7185';
          mctx.lineWidth = 1.15;
          mctx.beginPath();
          mctx.moveTo(tx + 1.5, ty + 1.5);
          mctx.lineTo(tx + tw - 1.5, ty + th - 1.5);
          mctx.moveTo(tx + tw - 1.5, ty + 1.5);
          mctx.lineTo(tx + 1.5, ty + th - 1.5);
          mctx.stroke();
        }
      }
    }

    // 2. Subtle dots for already-deployed operators so player immediately feels spatial orientation
    const activeTiles = new Map();
    for (const n of S.reminderNodes) {
      if (n.frame > live) break;
      const nm = parseNodeMeta(n);
      if (!nm.tile) continue;
      const k = `${nm.tile[0]},${nm.tile[1]}`;
      if (nm.kind === 'deploy') activeTiles.set(k, nm.tile);
      else if (nm.kind === 'retreat') activeTiles.delete(k);
    }
    for (const [col, row] of activeTiles.values()) {
      if (heroMeta && heroMeta.tile && heroMeta.tile[0] === col && heroMeta.tile[1] === row) continue;
      if (col < 0 || col >= cols || row < 0 || row >= rows) continue;
      const cx = ox + (col + 0.5) * cell;
      const cy = oy + (rows - 1 - row + 0.5) * cell;
      mctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
      mctx.beginPath();
      mctx.arc(cx, cy, Math.max(1.6, cell * 0.20), 0, Math.PI * 2);
      mctx.fill();
    }

    // 3. Pulsing glowing target tile beacon + directional arrow on heroNode.tile
    if (heroMeta && heroMeta.tile) {
      const [tc, tr] = heroMeta.tile;
      if (tc >= 0 && tc < cols && tr >= 0 && tr < rows) {
        const tgy = rows - 1 - tr;
        const tx = ox + tc * cell;
        const ty = oy + tgy * cell;
        const cx = tx + cell / 2;
        const cy = ty + cell / 2;

        const beaconColor = isCyanFlash ? '#7dd3fc' : (isAmber ? '#fbbf24' : '#38bdf8');
        const beaconFill = isCyanFlash ? 'rgba(56, 189, 248, 0.52)' : (isAmber ? 'rgba(251, 191, 36, 0.44)' : 'rgba(56, 189, 248, 0.38)');
        const pulseT = (now % 900) / 900;

        // Subtle crosshair guide lines along target row & col
        mctx.strokeStyle = isAmber ? 'rgba(251,191,36,0.22)' : 'rgba(56,189,248,0.20)';
        mctx.lineWidth = 1;
        mctx.beginPath();
        mctx.moveTo(ox, cy); mctx.lineTo(ox + gridW, cy);
        mctx.moveTo(cx, oy); mctx.lineTo(cx, oy + gridH);
        mctx.stroke();

        // Highlighted target tile fill + crisp glowing frame
        mctx.save();
        mctx.fillStyle = beaconFill;
        mctx.fillRect(tx, ty, cell - 0.8, cell - 0.8);
        mctx.shadowColor = beaconColor;
        mctx.shadowBlur = 7;
        mctx.strokeStyle = beaconColor;
        mctx.lineWidth = 1.6;
        mctx.strokeRect(tx + 0.4, ty + 0.4, cell - 1.6, cell - 1.6);
        mctx.restore();

        // Expanding animated radar pulse ring
        const ringR = cell * (0.45 + pulseT * 0.95);
        mctx.save();
        mctx.strokeStyle = beaconColor;
        mctx.globalAlpha = (1 - pulseT) * 0.92;
        mctx.lineWidth = 1.6;
        mctx.beginPath();
        mctx.arc(cx, cy, ringR, 0, Math.PI * 2);
        mctx.stroke();
        mctx.restore();

        // Crisp directional arrow pointing in heroMeta.direction
        const dir = heroMeta.direction || 'RIGHT';
        let angle = 0;
        if (dir === 'LEFT') angle = Math.PI;
        else if (dir === 'UP') angle = -Math.PI / 2;
        else if (dir === 'DOWN') angle = Math.PI / 2;

        mctx.save();
        mctx.translate(cx, cy);
        mctx.rotate(angle);
        const s = Math.max(3.6, cell * 0.46);
        mctx.fillStyle = '#ffffff';
        mctx.shadowColor = beaconColor;
        mctx.shadowBlur = 5;
        mctx.beginPath();
        mctx.moveTo(s * 0.85, 0);
        mctx.lineTo(-s * 0.45, -s * 0.62);
        mctx.lineTo(-s * 0.15, 0);
        mctx.lineTo(-s * 0.45, s * 0.62);
        mctx.closePath();
        mctx.fill();
        mctx.restore();
      }
    }
  }

  // ------------------------------------------------------------------ MODE 2: STRIP CANVAS HELPERS
  let W = 0; let H = 0; let DPR = 1;
  function resize() {
    DPR = window.devicePixelRatio || 1;
    if (S.mode === 'strip') {
      const r = el.canvas.getBoundingClientRect();
      W = Math.max(1, r.width); H = Math.max(1, r.height);
      el.canvas.width = Math.round(W * DPR);
      el.canvas.height = Math.round(H * DPR);
    }
  }
  window.addEventListener('resize', resize);

  function roundRect(x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function drawAvatarBox(charId, opName, x, y, size, radius, borderColor, dimmed) {
    const img = getAvatarImage(charId);
    ctx.save();
    roundRect(x, y, size, size, radius);
    ctx.clip();

    const g = ctx.createLinearGradient(x, y, x, y + size);
    g.addColorStop(0, '#1a2433');
    g.addColorStop(1, '#0e141e');
    ctx.fillStyle = g;
    ctx.fillRect(x, y, size, size);

    if (img) {
      if (dimmed) ctx.globalAlpha = 0.48;
      ctx.drawImage(img, x, y, size, size);
      ctx.globalAlpha = 1;
    } else {
      const mono = monogramOf(opName, charId);
      ctx.font = `700 ${Math.max(9, Math.round(size * 0.40))}px ${FONT}`;
      ctx.fillStyle = dimmed ? '#64748b' : '#cbd5e1';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(mono, x + size / 2, y + size / 2 + 0.5);
      ctx.textAlign = 'left';
    }
    ctx.restore();

    roundRect(x + 0.5, y + 0.5, size - 1, size - 1, radius);
    ctx.strokeStyle = borderColor || 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function drawSkillIconBox(skillId, fallbackTag, x, y, size, radius, borderColor, dimmed) {
    const img = getSkillIconImage(skillId);
    ctx.save();
    roundRect(x, y, size, size, radius);
    ctx.clip();

    ctx.fillStyle = '#0c231e';
    ctx.fillRect(x, y, size, size);

    if (img) {
      if (dimmed) ctx.globalAlpha = 0.48;
      ctx.drawImage(img, x, y, size, size);
      ctx.globalAlpha = 1;
    } else {
      ctx.font = `700 ${Math.max(8, Math.round(size * 0.46))}px ${FONT}`;
      ctx.fillStyle = dimmed ? '#64748b' : '#6ee7b7';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(fallbackTag || '技', x + size / 2, y + size / 2 + 0.5);
      ctx.textAlign = 'left';
    }
    ctx.restore();

    roundRect(x + 0.5, y + 0.5, size - 1, size - 1, radius);
    ctx.strokeStyle = borderColor || 'rgba(52,211,153,0.58)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function drawPill(x, y, text, style, height = 15, fontSize = 10, padX = 5, dimmed = false) {
    ctx.font = `700 ${fontSize}px ${FONT}`;
    const tw = ctx.measureText(text).width;
    const pw = Math.ceil(tw + padX * 2);
    roundRect(x, y, pw, height, 3);
    ctx.fillStyle = dimmed ? 'rgba(100,116,139,0.16)' : style.bg;
    ctx.fill();
    ctx.strokeStyle = dimmed ? 'rgba(100,116,139,0.32)' : style.border;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = dimmed ? C.ink3 : style.text;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + padX, y + height / 2 + 0.5);
    return pw;
  }

  // ------------------------------------------------------------------ canvas ribbon (Mode 2)
  function drawStripFrame() {
    if (W <= 1 || H <= 1) resize();
    if (W <= 1 || H <= 1) return;
    const now = performance.now();
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const gutter = TRACK_HEADER_W;
    const nowX = Math.round(gutter + (W - gutter) * 0.22);
    const ppf = V.zoom;
    const live = liveFrame();
    const center = S.magnetFollow ? live : V.viewFrame;
    if (S.magnetFollow) V.viewFrame = Math.round(live);
    const xOf = (f) => nowX + (f - center) * ppf;
    const fMin = center - (nowX - gutter) / ppf - 6;
    const fMax = center + (W - nowX) / ppf + 6;

    const rulerH = 18;
    const t1y = rulerH + 3;
    const t1h = Math.max(82, Math.round((H - rulerH - 9) * 0.68));
    const t2y = t1y + t1h + 3;
    const t2h = Math.max(36, H - t2y - 3);
    V.hitboxes = [];

    // subtle track lanes
    ctx.fillStyle = 'rgba(255,255,255,0.018)';
    ctx.fillRect(gutter, t1y, W - gutter, t1h);
    ctx.fillStyle = 'rgba(56,189,248,0.024)';
    ctx.fillRect(gutter, t2y, W - gutter, t2h);

    // track separator hairline
    ctx.strokeStyle = C.line;
    ctx.beginPath();
    ctx.moveTo(gutter, t2y - 1.5);
    ctx.lineTo(W, t2y - 1.5);
    ctx.stroke();

    // time ruler
    ctx.font = `10px ${MONO}`;
    ctx.textBaseline = 'middle';
    const minorStep = ppf >= 2.6 ? 5 : 10;
    for (let f = Math.ceil(fMin / minorStep) * minorStep; f <= fMax; f += minorStep) {
      const x = Math.round(xOf(f)) + 0.5;
      if (x < gutter) continue;
      const major = f % FPS === 0;
      ctx.strokeStyle = major ? 'rgba(148,163,184,0.34)' : 'rgba(148,163,184,0.12)';
      ctx.beginPath();
      ctx.moveTo(x, rulerH - (major ? 8 : 4));
      ctx.lineTo(x, rulerH);
      ctx.stroke();
      if (major) {
        ctx.strokeStyle = 'rgba(255,255,255,0.04)';
        ctx.beginPath();
        ctx.moveTo(x, t1y);
        ctx.lineTo(x, H - 3);
        ctx.stroke();
        ctx.fillStyle = C.ink3;
        ctx.fillText(clock(f).slice(0, 5), x + 4, 7);
      }
    }
    ctx.strokeStyle = C.line;
    ctx.beginPath();
    ctx.moveTo(gutter, rulerH + 0.5);
    ctx.lineTo(W, rulerH + 0.5);
    ctx.stroke();

    // left track header gutter
    ctx.fillStyle = 'rgba(8, 12, 18, 0.86)';
    ctx.fillRect(0, 0, gutter, H);
    ctx.strokeStyle = C.line;
    ctx.beginPath();
    ctx.moveTo(gutter + 0.5, 0);
    ctx.lineTo(gutter + 0.5, H);
    ctx.stroke();

    ctx.font = `700 9px ${MONO}`;
    ctx.fillStyle = S.magnetFollow ? C.cyan : C.ink3;
    ctx.fillText(S.magnetFollow ? 'MAGNET' : 'FREE', 9, 9);

    drawTrackLabel('主操作', 'REMIND', t1y, t1h, C.cyan);
    drawTrackLabel('自动暂停', S.autoPauseArmed ? '就绪' : '关闭', t2y, t2h, S.autoPauseArmed ? C.crimson : C.ink3);

    // clipped timeline content (x >= TRACK_HEADER_W)
    ctx.save();
    ctx.beginPath();
    ctx.rect(gutter + 1, 0, W - gutter - 1, H);
    ctx.clip();

    // soft amber preAlert zone ahead of NOW
    const pre = S.preAlertFrames || 45;
    const preStart = S.magnetFollow ? nowX : xOf(live);
    const preEnd = xOf(live + pre);
    if (preEnd > preStart) {
      const gz = ctx.createLinearGradient(preStart, 0, preEnd, 0);
      gz.addColorStop(0, 'rgba(251,191,36,0.12)');
      gz.addColorStop(0.28, 'rgba(251,191,36,0.06)');
      gz.addColorStop(1, 'rgba(251,191,36,0)');
      ctx.fillStyle = gz;
      ctx.fillRect(preStart, t1y, preEnd - preStart, t1h);
    }

    drawReminderTrack(xOf, fMin, fMax, live, t1y, t1h, now);
    drawPauseTrack(xOf, fMin, fMax, live, t2y, t2h, now);

    // smooth left-edge fade near TRACK_HEADER_W
    const fadeW = 28;
    const edgeFade = ctx.createLinearGradient(gutter + 1, 0, gutter + 1 + fadeW, 0);
    edgeFade.addColorStop(0, 'rgba(10, 14, 20, 0.94)');
    edgeFade.addColorStop(0.45, 'rgba(10, 14, 20, 0.45)');
    edgeFade.addColorStop(1, 'rgba(10, 14, 20, 0)');
    ctx.fillStyle = edgeFade;
    ctx.fillRect(gutter + 1, rulerH + 1, fadeW, H - rulerH - 1);

    // NOW playhead (#38bdf8 cyan)
    const nx = Math.round(S.magnetFollow ? nowX : xOf(live)) + 0.5;
    if (nx >= gutter && nx <= W) {
      ctx.strokeStyle = C.cyan;
      ctx.lineWidth = 1.6;
      ctx.shadowColor = C.cyan;
      ctx.shadowBlur = 7;
      ctx.beginPath();
      ctx.moveTo(nx, rulerH - 2);
      ctx.lineTo(nx, H);
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 1;

      ctx.fillStyle = C.cyan;
      ctx.beginPath();
      ctx.moveTo(nx - 4.5, rulerH - 6);
      ctx.lineTo(nx + 4.5, rulerH - 6);
      ctx.lineTo(nx, rulerH);
      ctx.closePath();
      ctx.fill();

      ctx.font = `700 9.5px ${MONO}`;
      const lbl = `${Math.floor(live)}帧`;
      const lw = ctx.measureText(lbl).width + 10;
      ctx.fillStyle = 'rgba(10, 14, 20, 0.92)';
      roundRect(nx + 6, 2, lw, 13, 3);
      ctx.fill();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
      ctx.stroke();
      ctx.fillStyle = C.cyan;
      ctx.fillText(lbl, nx + 11, 8.5);
    }

    ctx.restore();
  }

  function loop() {
    const now = performance.now();
    const live = liveFrame();
    if (S.mode === 'spotlight') {
      renderSpotlight(live, now);
    } else {
      drawStripFrame();
    }
    requestAnimationFrame(loop);
  }

  function drawTrackLabel(cn, en, y, h, accentColor) {
    ctx.fillStyle = accentColor;
    ctx.fillRect(0, y + 6, 2, Math.max(10, h - 12));
    ctx.font = `700 11px ${FONT}`;
    ctx.fillStyle = C.ink;
    ctx.textBaseline = 'middle';
    ctx.fillText(cn, 9, y + h / 2 - 6);
    ctx.font = `700 8.5px ${MONO}`;
    ctx.fillStyle = accentColor;
    ctx.fillText(en, 9, y + h / 2 + 7);
  }

  function drawReminderTrack(xOf, fMin, fMax, live, y, h, now) {
    const pre = S.preAlertFrames || 45;
    const fps = S.fps || FPS;
    const ch = Math.min(46, Math.max(36, Math.floor((h - 10) / 2)));
    const avSize = Math.min(32, ch - 8);
    const pad = Math.round((ch - avSize) / 2);
    const skSize = 18;
    const lanes = [-Infinity, -Infinity];
    const cards = [];

    for (const n of S.reminderNodes) {
      if (n.frame < fMin - 180 || n.frame > fMax + 20) continue;
      const x = xOf(n.frame);
      const cd = Math.round(n.frame - live);
      const past = cd < 0;
      const inPre = cd >= 0 && cd <= pre;
      const inFinal = cd >= 0 && cd <= FINAL_URGENT_FRAMES;
      const selected = V.selectedId === n.id;
      const edit = V.edits.get(n.id);
      const edited = Boolean(edit && edit.frame !== edit.originalFrame);
      const meta = parseNodeMeta(n);
      const showSkillIcon = meta.kind === 'skill' && Boolean(meta.skillId);

      // measure card width (including real 18×18 skill icon beside portrait on skill cards!)
      ctx.font = `700 10px ${FONT}`;
      const pillW = Math.ceil(ctx.measureText(meta.tag).width + 10);
      ctx.font = `500 11px ${FONT}`;
      const nameW = ctx.measureText(meta.opName).width;
      const topW = pillW + 5 + nameW;

      const cdText = past ? `${-cd}帧前` : (cd === 0 ? '立刻!' : `-${cd}帧`);
      const secText = !past && cd > 0 ? `${(cd / fps).toFixed(1)}s` : '';
      ctx.font = `700 14px ${MONO}`;
      const cdW = ctx.measureText(cdText).width;
      ctx.font = `500 10px ${MONO}`;
      const secW = secText ? ctx.measureText(secText).width + 5 : 0;
      const botW = cdW + secW;

      const skillSlotW = showSkillIcon ? (skSize + 5) : 0;
      const contentW = Math.max(topW, botW);
      const cw = Math.ceil(pad + avSize + skillSlotW + 7 + contentW + 8);
      const cx = x + 4;

      let lane = 0;
      if (cx >= lanes[0] + 5) {
        lane = 0;
      } else if (cx >= lanes[1] + 5) {
        lane = 1;
      } else {
        lane = lanes[0] <= lanes[1] ? 0 : 1;
      }
      lanes[lane] = cx + cw;

      const canSplit = h >= ch * 2 + 8;
      let cy;
      if (!canSplit) {
        cy = y + Math.round((h - ch) / 2);
      } else if (lane === 0) {
        cy = y + 3;
      } else {
        cy = y + h - ch - 3;
      }

      cards.push({ n, x, cx, cy, cw, ch, avSize, pad, skSize, showSkillIcon, skillSlotW, cd, past, inPre, inFinal, selected, edit, edited, meta, cdText, secText, lane });
    }

    // draw stems first so cards float cleanly above anchor hairlines
    for (const c of cards) {
      const sx = Math.round(c.x) + 0.5;
      ctx.strokeStyle = c.selected ? '#ffffff' : (c.inFinal ? C.amber : (c.inPre ? 'rgba(251,191,36,0.75)' : (c.past ? 'rgba(100,116,139,0.34)' : c.meta.style.border)));
      ctx.lineWidth = c.inFinal || c.selected ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(sx, y + 1);
      ctx.lineTo(sx, y + h - 1);
      ctx.stroke();
      ctx.lineWidth = 1;

      ctx.fillStyle = c.selected ? '#ffffff' : (c.inPre ? C.amber : (c.past ? C.ink3 : c.meta.style.accent));
      ctx.beginPath();
      ctx.arc(sx, c.cy + c.ch / 2, c.inFinal ? 2.6 : 2, 0, Math.PI * 2);
      ctx.fill();
    }

    // paint lane 0 before lane 1, and urgent / selected cards on top
    cards.sort((a, b) => (a.selected - b.selected) || (a.inFinal - b.inFinal) || (a.lane - b.lane) || (a.x - b.x));

    for (const c of cards) {
      const pulsePre = c.inPre ? 0.5 + 0.5 * Math.sin(now / 150) : 0;
      const pulseFinal = c.inFinal ? 0.5 + 0.5 * Math.sin(now / 65) : 0;

      ctx.save();
      roundRect(c.cx, c.cy, c.cw, c.ch, 6);
      if (c.past) {
        ctx.fillStyle = 'rgba(13, 18, 26, 0.72)';
      } else if (c.inFinal) {
        ctx.fillStyle = `rgba(42, 30, 12, ${0.90 + pulseFinal * 0.08})`;
      } else if (c.inPre) {
        ctx.fillStyle = `rgba(30, 24, 15, ${0.90 + pulsePre * 0.06})`;
      } else {
        ctx.fillStyle = 'rgba(16, 22, 31, 0.94)';
      }
      ctx.fill();

      if (c.inFinal) {
        ctx.shadowColor = C.amber;
        ctx.shadowBlur = 10 + pulseFinal * 12;
        ctx.strokeStyle = `rgba(253, 224, 71, ${0.82 + pulseFinal * 0.18})`;
        ctx.lineWidth = 1.6;
      } else if (c.inPre) {
        ctx.shadowColor = C.amber;
        ctx.shadowBlur = 5 + pulsePre * 7;
        ctx.strokeStyle = `rgba(251, 191, 36, ${0.58 + pulsePre * 0.34})`;
        ctx.lineWidth = 1.25;
      } else if (c.selected) {
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 1.5;
      } else {
        ctx.strokeStyle = c.past ? 'rgba(100,116,139,0.24)' : 'rgba(255,255,255,0.11)';
        ctx.lineWidth = 1;
      }
      ctx.stroke();
      ctx.restore();

      if (c.selected && (c.inPre || c.inFinal)) {
        roundRect(c.cx - 1, c.cy - 1, c.cw + 2, c.ch + 2, 7);
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }

      // operator portrait on the left
      const avBorder = c.inFinal ? C.amber : (c.inPre ? 'rgba(251,191,36,0.75)' : (c.past ? 'rgba(100,116,139,0.35)' : c.meta.style.border));
      drawAvatarBox(c.meta.charId, c.meta.opName, c.cx + c.pad, c.cy + c.pad, c.avSize, 5, avBorder, c.past);

      // REAL 18×18 skill icon stamped cleanly beside the operator portrait on skill cards
      if (c.showSkillIcon) {
        const skX = c.cx + c.pad + c.avSize + 4;
        const skY = c.cy + Math.round((c.ch - c.skSize) / 2);
        const skBorder = c.past ? 'rgba(100,116,139,0.35)' : (c.inPre ? 'rgba(251,191,36,0.75)' : 'rgba(52,211,153,0.72)');
        drawSkillIconBox(c.meta.skillId, c.meta.tag, skX, skY, c.skSize, 4, skBorder, c.past);
      }

      // top line: action tag pill + short operator name
      const tx = c.cx + c.pad + c.avSize + c.skillSlotW + 7;
      const topY = c.cy + 5;
      const pillW = drawPill(tx, topY, c.meta.tag, c.meta.style, 15, 10, 5, c.past);
      ctx.font = `500 11px ${FONT}`;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = c.past ? C.ink3 : (c.inFinal ? '#fef3c7' : C.ink2);
      ctx.fillText(c.meta.opName, tx + pillW + 5, topY + 8);

      // bottom line: bold monospace countdown + subtle seconds
      const botY = c.cy + c.ch - 10;
      ctx.font = `700 14px ${MONO}`;
      ctx.fillStyle = c.past ? C.ink3 : (c.inFinal ? '#fef08a' : (c.inPre ? C.amber : '#f8fafc'));
      ctx.fillText(c.cdText, tx, botY);
      if (c.secText) {
        const cdW = ctx.measureText(c.cdText).width;
        ctx.font = `500 10px ${MONO}`;
        ctx.fillStyle = c.inFinal ? 'rgba(254, 240, 138, 0.85)' : (c.inPre ? 'rgba(251, 191, 36, 0.78)' : C.ink3);
        ctx.fillText(c.secText, tx + cdW + 5, botY + 1);
      }

      // delta badge for locally nudged nodes
      if (c.edited) {
        const d = c.edit.frame - c.edit.originalFrame;
        const dt = `Δ${d > 0 ? '+' : ''}${d}`;
        ctx.font = `700 9px ${MONO}`;
        const tw = ctx.measureText(dt).width + 6;
        const bx = c.cx + c.cw - tw - 2;
        const by = c.cy - 4;
        roundRect(bx, by, tw, 11, 3);
        ctx.fillStyle = '#c084fc';
        ctx.fill();
        ctx.fillStyle = '#12061c';
        ctx.fillText(dt, bx + 3, by + 5.5);
      }

      V.hitboxes.push({ id: c.n.id, x0: c.x - 4, x1: c.cx + c.cw, y0: c.cy, y1: c.cy + c.ch });
    }
  }

  function buildPauseClusters(nodes) {
    const clusters = [];
    let i = 0;
    while (i < nodes.length) {
      let j = i;
      while (j + 1 < nodes.length && nodes[j + 1].frame - nodes[j].frame < MIN_PAUSE_GAP) j += 1;
      if (j > i) clusters.push(nodes.slice(i, j + 1));
      i = j + 1;
    }
    return clusters;
  }

  function drawPauseTrack(xOf, fMin, fMax, live, y, h, now) {
    const nodes = S.pauseNodes;
    const mid = y + h / 2;
    const pre = S.preAlertFrames || 45;
    const clusters = buildPauseClusters(nodes);
    const inCluster = new Set();
    for (const grp of clusters) for (const n of grp) inCluster.add(n.id);

    // 1. <5f adjacent auto-pause clusters (amber highlight + mini avatars + 划火柴/AFA badge)
    for (const grp of clusters) {
      const first = grp[0];
      const last = grp[grp.length - 1];
      if (last.frame < fMin - 60 || first.frame > fMax + 60) continue;
      const xa = xOf(first.frame);
      const xb = xOf(last.frame);
      const span = last.frame - first.frame;

      roundRect(xa - 9, y + 3, Math.max(20, xb - xa + 18), h - 6, 5);
      ctx.fillStyle = 'rgba(251, 191, 36, 0.16)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.78)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 2]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1;

      const avSize = 20;
      const showOps = grp.slice(0, 2);
      const cd = Math.round(first.frame - live);
      const cdStr = first.frame < live ? '已过' : `-${cd}帧`;
      ctx.font = `700 10.5px ${MONO}`;
      const cdW = ctx.measureText(cdStr).width;
      const avGroupW = showOps.length * 16 + 4;
      const leftPillW = avGroupW + cdW + 12;
      const lpx = xa - 12 - leftPillW;
      const lpy = mid - 13;

      roundRect(lpx, lpy, leftPillW, 26, 5);
      ctx.fillStyle = 'rgba(24, 20, 12, 0.90)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
      ctx.stroke();

      showOps.forEach((gn, idx) => {
        const m = parseNodeMeta(gn);
        drawAvatarBox(m.charId, m.opName, lpx + 4 + idx * 16, mid - avSize / 2, avSize, 4, 'rgba(251,191,36,0.65)', first.frame < live);
      });
      ctx.font = `700 10.5px ${MONO}`;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = first.frame < live ? C.ink3 : C.amber;
      ctx.fillText(cdStr, lpx + 6 + avGroupW, mid + 0.5);

      ctx.font = `700 10px ${FONT}`;
      const adviceText = `<${MIN_PAUSE_GAP}帧 · ${span}帧 · ${PAUSE_ADVICE}`;
      const tw = ctx.measureText(adviceText).width + 12;
      const bx = xb + 12;
      roundRect(bx, mid - 9, tw, 18, 4);
      ctx.fillStyle = 'rgba(251, 191, 36, 0.92)';
      ctx.fill();
      ctx.fillStyle = '#181003';
      ctx.fillText(adviceText, bx + 6, mid + 0.5);
    }

    // 2. Pause diamonds + 20x20 avatar mini-badges
    for (const n of nodes) {
      if (n.frame < fMin - 80 || n.frame > fMax + 40) continue;
      const x = xOf(n.frame);
      const cd = Math.round(n.frame - live);
      const past = cd < 0;
      const near = cd >= 0 && cd <= pre;
      const selected = V.selectedId === n.id;
      const fl = V.flashes.get(n.id);
      const age = fl ? now - fl.at : Infinity;
      const flashing = age < 700;
      const clustered = inCluster.has(n.id);

      const lx = xOf(n.frame - (S.pauseLeadFrames || 0));
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.42)';
      ctx.beginPath();
      ctx.moveTo(Math.round(lx) + 0.5, y + 4);
      ctx.lineTo(Math.round(lx) + 0.5, y + h - 4);
      ctx.stroke();

      const r = 6.5;
      let fill = (clustered || n._adjacent) ? C.amber : (S.autoPauseArmed ? C.crimson : C.ink3);
      if (past && !flashing) fill = fl && fl.kind === 'debounced' ? 'rgba(251,191,36,0.48)' : 'rgba(56,189,248,0.48)';
      if (flashing) {
        const k = 1 - age / 700;
        ctx.shadowColor = fl.kind === 'debounced' ? C.amber : C.cyan;
        ctx.shadowBlur = 22 * k;
        fill = fl.kind === 'debounced' ? C.amber : C.cyan;
        ctx.fillStyle = `rgba(56,189,248,${0.18 * k})`;
        ctx.fillRect(x - 28 * k - 6, y, 56 * k + 12, h);
      }
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.moveTo(x, mid - r);
      ctx.lineTo(x + r, mid);
      ctx.lineTo(x, mid + r);
      ctx.lineTo(x - r, mid);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;

      if (selected) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.lineWidth = 1;
      }

      ctx.fillStyle = '#081018';
      ctx.fillRect(x - 2.3, mid - 2.8, 1.6, 5.6);
      ctx.fillRect(x + 0.7, mid - 2.8, 1.6, 5.6);

      let hitRight = x + 9;
      if (!clustered) {
        const meta = parseNodeMeta(n);
        const avSize = 20;
        const bh = 26;
        const bx = x + 10;
        const by = mid - bh / 2;

        const cdText = past ? (fl && fl.kind === 'debounced' ? '防抖跳过' : '已停帧') : `-${cd}帧`;
        ctx.font = `700 9.5px ${FONT}`;
        const tagW = Math.ceil(ctx.measureText(meta.miniTag).width + 8);
        ctx.font = `700 11px ${MONO}`;
        const cdW = ctx.measureText(cdText).width;
        const bw = Math.ceil(3 + avSize + 5 + tagW + 5 + cdW + 7);

        roundRect(bx, by, bw, bh, 5);
        ctx.fillStyle = past ? 'rgba(13, 18, 26, 0.68)' : (near ? 'rgba(32, 24, 14, 0.92)' : 'rgba(15, 22, 32, 0.90)');
        ctx.fill();
        ctx.strokeStyle = selected ? '#f8fafc' : (near ? 'rgba(251,191,36,0.65)' : (past ? 'rgba(100,116,139,0.22)' : 'rgba(255,255,255,0.10)'));
        ctx.lineWidth = selected ? 1.3 : 1;
        ctx.stroke();
        ctx.lineWidth = 1;

        drawAvatarBox(meta.charId, meta.opName, bx + 3, mid - avSize / 2, avSize, 4, past ? 'rgba(100,116,139,0.3)' : meta.style.border, past);

        const tagX = bx + 3 + avSize + 5;
        drawPill(tagX, mid - 7, meta.miniTag, meta.style, 14, 9.5, 4, past);

        ctx.font = `700 11px ${MONO}`;
        ctx.textBaseline = 'middle';
        ctx.fillStyle = past ? C.ink3 : (near ? C.amber : C.ink);
        ctx.fillText(cdText, tagX + tagW + 5, mid + 0.5);

        hitRight = bx + bw;
      }

      V.hitboxes.push({ id: n.id, x0: x - 9, x1: hitRight, y0: y + 2, y1: y + h - 2 });
    }
  }

  // ------------------------------------------------------------------ interactions
  el.btnModeSpotlight.addEventListener('click', () => {
    if (S.mode !== 'spotlight') applyMode('spotlight', { notifyMain: true });
  });
  el.btnModeStrip.addEventListener('click', () => {
    if (S.mode !== 'strip') applyMode('strip', { notifyMain: true });
  });
  if (el.adbDotBtn) {
    el.adbDotBtn.addEventListener('click', () => {
      if (bridge) call(bridge.refreshInstances);
      toast(S.adb.connected ? `MuMu 已直连 (${S.adb.serial || '模拟器'})` : '正在探测 MuMu 12 实例…');
    });
  }

  el.canvas.addEventListener('pointerdown', (e) => {
    const r = el.canvas.getBoundingClientRect();
    const x = e.clientX - r.left; const y = e.clientY - r.top;
    const hit = V.hitboxes.slice().reverse().find((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1);
    if (hit) { V.selectedId = V.selectedId === hit.id ? null : hit.id; renderSelection(); return; }
    V.panning = { x: e.clientX, view: V.viewFrame, moved: false };
    el.canvas.setPointerCapture(e.pointerId);
  });
  el.canvas.addEventListener('pointermove', (e) => {
    if (!V.panning) return;
    const dx = e.clientX - V.panning.x;
    if (Math.abs(dx) > 3 && !V.panning.moved) { V.panning.moved = true; setMagnet(false); el.wrap.classList.add('panning'); }
    if (V.panning.moved) V.viewFrame = Math.round(V.panning.view - dx / V.zoom);
  });
  const endPan = () => {
    if (V.panning && !V.panning.moved) { V.selectedId = null; renderSelection(); }
    V.panning = null; el.wrap.classList.remove('panning');
  };
  el.canvas.addEventListener('pointerup', endPan);
  el.canvas.addEventListener('pointercancel', endPan);
  el.canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey) { V.zoom = Math.min(8, Math.max(1.0, V.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12))); return; }
    setMagnet(false);
    V.viewFrame += (e.deltaY > 0 || e.deltaX > 0 ? 1 : -1) * (e.shiftKey ? 30 : 3);
  }, { passive: false });

  window.addEventListener('keydown', (e) => {
    if (e.target && e.target.tagName === 'SELECT') return;
    if (e.key === 'Tab') {
      applyMode(S.mode === 'spotlight' ? 'strip' : 'spotlight', { notifyMain: true });
      e.preventDefault();
      return;
    }
    if (e.key === 'm' || e.key === 'M') { setMagnet(!S.magnetFollow); e.preventDefault(); }
    if (e.key === 's' || e.key === 'S') { toggleSound(); e.preventDefault(); }
    if (e.key === 'a' || e.key === 'A') { alignToLiveNow(); e.preventDefault(); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const step = e.shiftKey ? 5 : 1;
      const d = (e.key === 'ArrowLeft' ? -1 : 1) * step;
      if (V.selectedId) nudge(d); else { setMagnet(false); V.viewFrame += d * (e.ctrlKey ? 30 : 1); }
      e.preventDefault();
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { V.zoom = Math.min(8, Math.max(1.0, V.zoom * (e.key === 'ArrowUp' ? 1.15 : 1 / 1.15))); e.preventDefault(); }
    if (e.key === 'Escape') { V.selectedId = null; renderSelection(); }
  });

  function renderAlignBadge() {
    if (!el.alignReset) return;
    if (V.totalShiftFrames === 0) {
      el.alignReset.hidden = true;
      el.alignReset.textContent = '';
    } else {
      el.alignReset.hidden = false;
      el.alignReset.textContent = `${V.totalShiftFrames > 0 ? '+' : ''}${V.totalShiftFrames}帧 ×`;
    }
  }

  function alignToLiveNow() {
    const live = Math.round(liveFrame());
    const { hero } = pickSpotlightNodes(live);
    if (!hero) { toast('暂无待对齐的动作节点', 'warn'); return; }
    const delta = live - hero.frame;
    if (delta === 0) { toast('当前帧已精准对齐，无需偏移', 'ok'); return; }
    const fromFrame = hero.frame;
    for (const n of S.reminderNodes) {
      if (n.frame >= fromFrame) n.frame = Math.max(0, Math.round(n.frame + delta));
    }
    for (const p of S.pauseNodes) {
      if (p.frame >= fromFrame) p.frame = Math.max(0, Math.round(p.frame + delta));
    }
    S.pauseNodes = markAdjacent(S.pauseNodes);
    V.totalShiftFrames += delta;
    V.alerted.clear();
    V.heroKey = '';
    V.queueSig = '';
    renderAlignBadge();
    if (bridge && typeof bridge.shiftOffset === 'function') {
      call(bridge.shiftOffset, { delta, fromFrame, totalShift: V.totalShiftFrames });
    }
    toast(`已按当前帧对齐：本动及后续整体 ${delta > 0 ? '+' : ''}${delta}帧`, 'ok');
  }

  function resetLiveShift() {
    if (V.totalShiftFrames === 0) return;
    for (const n of S.reminderNodes) {
      if (V.baseReminderFrames.has(n.id)) n.frame = V.baseReminderFrames.get(n.id);
    }
    for (const p of S.pauseNodes) {
      if (V.basePauseFrames.has(p.id)) p.frame = V.basePauseFrames.get(p.id);
    }
    S.pauseNodes = markAdjacent(S.pauseNodes);
    V.totalShiftFrames = 0;
    V.alerted.clear();
    V.heroKey = '';
    V.queueSig = '';
    renderAlignBadge();
    if (bridge && typeof bridge.shiftOffset === 'function') {
      call(bridge.shiftOffset, { reset: true, delta: 0, totalShift: 0 });
    }
    toast('已复位延迟校准（0帧）', 'ok');
  }

  if (el.alignNow) el.alignNow.addEventListener('click', alignToLiveNow);
  if (el.alignReset) el.alignReset.addEventListener('click', resetLiveShift);

  function toggleSound() {
    S.soundEnabled = !S.soundEnabled;
    if (el.sound) el.sound.classList.toggle('muted', !S.soundEnabled);
    if (el.soundWaves) el.soundWaves.style.opacity = S.soundEnabled ? '1' : '0.18';
    toast(S.soundEnabled ? '提示音已开启' : '提示音已静音', 'ok');
  }
  if (el.sound) el.sound.addEventListener('click', toggleSound);

  function setMagnet(on) {
    if (S.magnetFollow === !!on) return;
    S.magnetFollow = !!on;
    if (!on) V.viewFrame = Math.round(liveFrame());
    el.magnet.classList.toggle('on', S.magnetFollow);
    if (bridge) call(bridge.setMagnetFollow, S.magnetFollow);
  }

  function nudge(delta) {
    if (!V.selectedId) {
      const next = S.reminderNodes.find((n) => n.frame >= S.frame);
      if (!next) { toast('没有可微调的节点', 'warn'); return; }
      V.selectedId = next.id;
    }
    const n = nodeById(V.selectedId);
    if (!n) return;
    const track = S.pauseNodes.includes(n) ? 'pause' : 'reminder';
    const e = V.edits.get(n.id) || { id: n.id, track, originalFrame: n.frame, frame: n.frame, label: n.label || n.name || n.id };
    e.frame = Math.max(0, e.frame + delta);
    n.frame = e.frame;
    V.edits.set(n.id, e);
    if (track === 'pause') S.pauseNodes = markAdjacent(S.pauseNodes.sort((a, b) => a.frame - b.frame));
    else S.reminderNodes.sort((a, b) => a.frame - b.frame);
    V.alerted.delete(n.id);
    if (bridge) call(bridge.nudgeFrame, n.id, delta);
    renderSelection();
  }

  el.magnet.addEventListener('click', () => setMagnet(!S.magnetFollow));
  el.arm.addEventListener('change', () => {
    S.autoPauseArmed = el.arm.checked;
    if (bridge) call(bridge.setAutoPauseArmed, S.autoPauseArmed);
    V.heroKey = '';
    toast(S.autoPauseArmed ? '自动暂停已武装' : '自动暂停已解除', S.autoPauseArmed ? '' : 'warn');
  });
  el.opacity.addEventListener('input', () => {
    const v = Number(el.opacity.value) / 100;
    S.opacity = v;
    el.opacityVal.textContent = el.opacity.value;
    if (bridge) call(bridge.setOpacity, v); else document.body.style.opacity = String(v);
  });
  el.lock.addEventListener('click', () => {
    S.clickThrough = !S.clickThrough;
    el.hud.classList.toggle('locked', S.clickThrough);
    if (bridge) call(bridge.setClickThrough, S.clickThrough);
    toast(S.clickThrough ? '鼠标穿透已锁定 · 悬停控制条可临时操作' : '鼠标穿透已解锁', S.clickThrough ? 'warn' : '');
  });
  for (const zone of document.querySelectorAll('.hover-zone')) {
    zone.addEventListener('mouseenter', () => { if (S.clickThrough && bridge) call(bridge.setInteractiveHover, true); });
    zone.addEventListener('mouseleave', () => { if (S.clickThrough && bridge) call(bridge.setInteractiveHover, false); });
  }
  el.close.addEventListener('click', () => { if (bridge) call(bridge.close); else window.close(); });
  el.adbSelect.addEventListener('change', () => {
    S.adb.serial = el.adbSelect.value;
    if (bridge) call(bridge.selectInstance, S.adb.serial);
    if (DEMO) { S.adb.connected = !!S.adb.serial; renderChrome(); }
    toast(`已切换实例 ${S.adb.serial}`);
  });
  el.adbRefresh.addEventListener('click', () => { if (bridge) call(bridge.refreshInstances); toast('正在探测 MuMu 12 实例…'); });
  el.testPause.addEventListener('click', () => {
    if (bridge && !DEMO) call(bridge.testPause); else onPauseFired({ nodeId: null });
    toast('已向 MuMu 发送停帧指令');
  });

  // windup recorder: ① 起手 → ② 生效 → ③ 回写
  function localFrame() { return Math.round(liveFrame()); }
  el.recTrigger.addEventListener('click', () => {
    S.recorder = { ...S.recorder, state: 'armed', skillTriggerFrame: localFrame(), effectHitFrame: null, windupFrames: null };
    if (bridge && !DEMO) call(bridge.recorder.markTrigger);
    renderRecorder();
  });
  el.recEffect.addEventListener('click', () => {
    const r = S.recorder;
    if (r.state !== 'armed') return;
    const hit = localFrame();
    S.recorder = { ...r, state: 'complete', effectHitFrame: hit, windupFrames: hit - r.skillTriggerFrame };
    if (bridge && !DEMO) call(bridge.recorder.markEffect);
    renderRecorder();
  });
  el.recCommit.addEventListener('click', () => {
    const r = S.recorder;
    if (r.state !== 'complete') return;
    if (bridge && !DEMO) call(bridge.recorder.commit);
    toast(`抬手 ${r.windupFrames}帧 (攻速${r.baselineAspd || 100}) 已回写主台`);
    S.recorder = { ...r, state: 'idle', skillTriggerFrame: null, effectHitFrame: null, windupFrames: null };
    renderRecorder();
  });
  el.recStatus.addEventListener('dblclick', () => { if (bridge && !DEMO) call(bridge.recorder.reset); S.recorder = { ...S.recorder, state: 'idle' }; renderRecorder(); });

  el.nudgeMinus.addEventListener('click', () => nudge(-1));
  el.nudgePlus.addEventListener('click', () => nudge(1));
  el.writeback.addEventListener('click', () => {
    const edits = [...V.edits.values()].filter((e) => e.frame !== e.originalFrame)
      .map((e) => ({ id: e.id, track: e.track, label: e.label, originalFrame: e.originalFrame, frame: e.frame, delta: e.frame - e.originalFrame }));
    if (!edits.length) { toast('没有待回写的微调', 'warn'); return; }
    if (bridge) call(bridge.writeBackNodes, edits);
    toast(`已回写 ${edits.length} 个节点到主窗口 · 主台重算中`);
    V.edits.clear();
    renderSelection();
  });

  // ------------------------------------------------------------------ demo / preview timeline
  function demoState() {
    return {
      title: '#5-799-C · 酒神缇缇永控轴',
      fps: FPS,
      preAlertFrames: 45,
      pauseLeadFrames: 1,
      mapMini: DEMO_MAP_MINI,
      ws: { connected: true },
      adb: {
        connected: true,
        serial: '127.0.0.1:16384',
        instances: [
          { serial: '127.0.0.1:16384', label: 'MuMu 12 #0 (16384)', status: 'device' },
          { serial: '127.0.0.1:16416', label: 'MuMu 12 #1 (16416)', status: 'device' },
        ],
      },
      reminderNodes: [
        { id: 'r1', frame: 2088, charId: 'char_151_myrtle', opName: '桃金娘', action: 'deploy', skillId: 'skcom_assist_cost[2]', skillIndex: 1, tile: [4, 6], direction: 'RIGHT', rarity: 4, label: '桃金娘 部署' },
        { id: 'r2', frame: 2124, charId: 'char_222_bpipe', opName: '风笛', action: 'deploy', skillId: 'skchr_bpipe_3', skillIndex: 3, tile: [6, 6], direction: 'RIGHT', rarity: 6, label: '风笛 部署' },
        { id: 'r3', frame: 2154, charId: 'char_4056_titi', opName: '缇缇', action: 'deploy', skillId: 'skchr_titi_3', skillIndex: 3, tile: [6, 5], direction: 'LEFT', autoPause: true, rarity: 6, label: '缇缇 部署' },
        { id: 'r4', frame: 2202, charId: 'char_4056_titi', opName: '缇缇', action: 'skill', skillId: 'skchr_titi_3', skillIndex: 3, skillSlot: 'S3', tile: [6, 5], direction: 'LEFT', autoPause: true, rarity: 6, label: '缇缇 S3 旧日绽放' },
        { id: 'r5', frame: 2236, charId: 'char_1042_phatm2', opName: '酒神', action: 'skill', skillId: 'skchr_phatm2_2', skillIndex: 2, skillSlot: 'S2', tile: [5, 5], direction: 'RIGHT', rarity: 6, label: '酒神 S2 群体性谵妄' },
        { id: 'r6', frame: 2274, charId: 'char_2025_shu', opName: '黍', action: 'skill', skillId: 'skchr_shu_3', skillIndex: 3, skillSlot: 'S3', tile: [6, 4], direction: 'LEFT', autoPause: true, rarity: 6, label: '黍 S3 离离枯荣' },
        { id: 'r7', frame: 2314, charId: 'char_2026_yu', opName: '余', action: 'skill', skillId: 'skchr_yu_2', skillIndex: 2, skillSlot: 'S2', tile: [7, 4], direction: 'LEFT', autoPause: true, rarity: 6, label: '余 S2 厚礼上宾' },
        { id: 'r8', frame: 2356, charId: 'char_222_bpipe', opName: '风笛', action: 'skill', skillId: 'skchr_bpipe_3', skillIndex: 3, skillSlot: 'S3', tile: [6, 6], direction: 'RIGHT', rarity: 6, label: '风笛 S3 闭膛连发' },
        { id: 'r9', frame: 2398, charId: 'char_4056_titi', opName: '缇缇', action: 'cancel_skill', skillId: 'skchr_titi_3', skillIndex: 3, skillSlot: 'S3', tile: [6, 5], direction: 'LEFT', rarity: 6, label: '缇缇 S3 手动关' },
        { id: 'r10', frame: 2444, charId: 'char_1035_wisdel', opName: '维什戴尔', action: 'deploy', skillId: 'skchr_wisdel_3', skillIndex: 3, tile: [8, 5], direction: 'LEFT', autoPause: true, rarity: 6, label: '维什戴尔 部署' },
        { id: 'r11', frame: 2496, charId: 'char_222_bpipe', opName: '风笛', action: 'retreat', tile: [6, 6], direction: 'RIGHT', rarity: 6, label: '风笛 撤退 (返费)' },
      ],
      pauseNodes: [
        { id: 'p1', sourceActionId: 'r3', frame: 2153, charId: 'char_4056_titi', opName: '缇缇', action: 'deploy', tile: [6, 5], direction: 'LEFT', label: '缇缇落地前' },
        { id: 'p2', sourceActionId: 'r4', frame: 2201, charId: 'char_4056_titi', opName: '缇缇', action: 'skill', skillId: 'skchr_titi_3', skillIndex: 3, skillSlot: 'S3', tile: [6, 5], direction: 'LEFT', label: '缇缇S3前' },
        { id: 'p3', sourceActionId: 'r6', frame: 2273, charId: 'char_2025_shu', opName: '黍', action: 'skill', skillId: 'skchr_shu_3', skillIndex: 3, skillSlot: 'S3', tile: [6, 4], direction: 'LEFT', label: '黍S3前' },
        { id: 'p4', sourceActionId: 'r6', frame: 2276, charId: 'char_1043_leizi2', opName: '惊蛰', action: 'skill', skillId: 'skchr_leizi2_1', skillIndex: 1, skillSlot: 'S1', tile: [8, 4], direction: 'LEFT', label: '惊蛰S1预备' },
        { id: 'p5', sourceActionId: 'r7', frame: 2313, charId: 'char_2026_yu', opName: '余', action: 'skill', skillId: 'skchr_yu_2', skillIndex: 2, skillSlot: 'S2', tile: [7, 4], direction: 'LEFT', label: '余S2前' },
        { id: 'p6', sourceActionId: 'r10', frame: 2443, charId: 'char_1035_wisdel', opName: '维什戴尔', action: 'deploy', tile: [8, 5], direction: 'LEFT', label: '维什戴尔前' },
      ],
      recorder: { state: 'armed', label: '酒神 S2', charId: 'char_1042_phatm2', skillId: 'skchr_phatm2_2', baselineAspd: 115, skillTriggerFrame: 2150 },
    };
  }

  function demoAutoPause(f) {
    if (!S.autoPauseArmed) return;
    for (const n of S.pauseNodes) {
      if (V.demoFired.has(n.id)) continue;
      const at = n.frame - (S.pauseLeadFrames || 0);
      if (f < at) break;
      V.demoFired.add(n.id);
      if (f - at > 3) continue;
      if (V.lastDemoTrigger != null && f - V.lastDemoTrigger < MIN_PAUSE_GAP) { onPauseFired({ nodeId: n.id, kind: 'debounced' }); continue; }
      V.lastDemoTrigger = f;
      onPauseFired({ nodeId: n.id, kind: 'fired' });
    }
  }

  function startDemo() {
    if (!bridge) document.body.classList.add('standalone');
    applyState(demoState());
    const start = Number(query.get('frame')) || 2170;
    const loopStart = 2040; const loopEnd = 2560;
    let f = start;
    for (const n of S.pauseNodes) if (n.frame - S.pauseLeadFrames < start) { V.demoFired.add(n.id); V.flashes.set(n.id, { at: -1e9, kind: 'fired' }); }
    for (const n of S.reminderNodes) if (n.frame <= start) V.alerted.set(n.id, 'hit');
    S.cost = 24;
    applyTick({ frame: f, cost: S.cost });
    V.edits.set('r5', { id: 'r5', track: 'reminder', originalFrame: 2235, frame: 2236, label: '酒神 S2 群体性谵妄' });
    V.selectedId = 'r5';
    renderSelection();
    if (query.has('static')) return;
    setInterval(() => {
      f += 1;
      if (f > loopEnd) { f = loopStart; S.cost = 8; }
      if (f % FPS === 0) S.cost = Math.min(99, (S.cost || 0) + 1);
      applyTick({ frame: f, cost: S.cost });
    }, 1000 / FPS);
  }

  // ------------------------------------------------------------------ boot
  applyMode(S.mode, { notifyMain: false });
  resize();
  requestAnimationFrame(loop);
  if (bridge) {
    bridge.onState(applyState);
    bridge.onTick((t) => { S.ws.connected = true; applyTick({ ...t, live: true }); });
    bridge.onPauseFired(onPauseFired);
    bridge.onInstances((list) => applyState({ adb: { instances: list || [] } }));
    bridge.onRecorder((snap) => applyState({ recorder: snap }));
  }
  if (DEMO) startDemo();
  if (bridge) call(bridge.ready);
  renderChrome();
}());
