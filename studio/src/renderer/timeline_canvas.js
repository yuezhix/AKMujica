/* Mujica CC Studio — v3 Unified Offline Icon Cache (Avatars + Skills + Enemies)
 * + Compact Icon-First 60fps High-DPI Timeline Canvas with Draggable Playhead
 *   & Direct Horizontal Action Dragging.
 * Offline protocol:
 *   mujica-asset://avatars/${encodeURIComponent(charId)}.webp
 *   mujica-asset://skills/${encodeURIComponent(skillId)}.webp
 *   mujica-asset://enemies/${encodeURIComponent(enemyId)}.webp
 */
(function () {
  'use strict';

  const FPS = 30;
  const FONT = '"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif';
  const MONO = '"Cascadia Mono","Consolas","Microsoft YaHei UI",monospace';

  const PROF_COLORS = {
    PIONEER: '#38bdf8',
    WARRIOR: '#f97316',
    TANK: '#60a5fa',
    SNIPER: '#f43f5e',
    CASTER: '#a78bfa',
    MEDIC: '#34d399',
    SUPPORT: '#eab308',
    SPECIAL: '#22d3ee',
  };

  const RARITY_COLORS = {
    6: '#f59e0b',
    5: '#facc15',
    4: '#c084fc',
    3: '#60a5fa',
    2: '#94a3b8',
    1: '#64748b',
  };

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  // ==================== Shared Offline Icon Cache (Avatars, Skills, Enemies) ====================
  const caches = {
    avatars: new Map(),
    skills: new Map(),
    enemies: new Map(),
  };
  const iconListeners = new Set();
  let iconCacheVersion = 0;

  function withCacheVer(url) {
    if (!url || !iconCacheVersion) return url;
    return `${url}${url.includes('?') ? '&' : '?'}v=${iconCacheVersion}`;
  }

  function avatarUrl(charId) {
    if (!charId) return '';
    const api = window.mujicaStudio || null;
    const base = (api && typeof api.getAvatarUrl === 'function')
      ? api.getAvatarUrl(charId)
      : `mujica-asset://avatars/${encodeURIComponent(String(charId))}.webp`;
    return withCacheVer(base);
  }

  function skillIconUrl(skillId) {
    if (!skillId) return '';
    const api = window.mujicaStudio || null;
    const base = (api && typeof api.getSkillIconUrl === 'function')
      ? api.getSkillIconUrl(skillId)
      : `mujica-asset://skills/${encodeURIComponent(String(skillId))}.webp`;
    return withCacheVer(base);
  }

  function enemyIconUrl(enemyId) {
    if (!enemyId) return '';
    const api = window.mujicaStudio || null;
    const base = (api && typeof api.getEnemyIconUrl === 'function')
      ? api.getEnemyIconUrl(enemyId)
      : `mujica-asset://enemies/${encodeURIComponent(String(enemyId))}.webp`;
    return withCacheVer(base);
  }

  function bustCache() {
    iconCacheVersion += 1;
    caches.avatars.clear();
    caches.skills.clear();
    caches.enemies.clear();
    notifyIconListeners();
  }

  let _notifyScheduled = false;
  function notifyIconListeners() {
    if (_notifyScheduled) return;
    _notifyScheduled = true;
    requestAnimationFrame(() => {
      _notifyScheduled = false;
      for (const fn of iconListeners) {
        try { fn(); } catch (_) { /* isolate canvas listener errors */ }
      }
    });
  }

  function requestAsset(bucket, id, urlFn) {
    if (!id) return null;
    const key = String(id);
    const map = caches[bucket];
    let rec = map.get(key);
    if (rec) return rec;
    const img = new Image();
    rec = { img, status: 'loading' };
    map.set(key, rec);
    img.onload = () => {
      rec.status = img.naturalWidth > 0 ? 'loaded' : 'error';
      notifyIconListeners();
    };
    img.onerror = () => {
      rec.status = 'error';
      notifyIconListeners();
    };
    const u = urlFn(key);
    if (u) img.src = u;
    else rec.status = 'error';
    return rec;
  }

  function requestAvatar(charId) { return requestAsset('avatars', charId, avatarUrl); }
  function requestSkillIcon(skillId) { return requestAsset('skills', skillId, skillIconUrl); }
  function requestEnemyIcon(enemyId) { return requestAsset('enemies', enemyId, enemyIconUrl); }

  function preloadAvatars(ids) {
    if (!Array.isArray(ids)) return;
    for (const id of ids) if (id) requestAvatar(id);
  }
  function preloadSkills(ids) {
    if (!Array.isArray(ids)) return;
    for (const id of ids) if (id) requestSkillIcon(id);
  }
  function preloadEnemies(ids) {
    if (!Array.isArray(ids)) return;
    for (const id of ids) if (id) requestEnemyIcon(id);
  }

  function drawAvatar(ctx, opts) {
    const {
      charId,
      nameZh = '',
      profession = '',
      rarity = 6,
      x,
      y,
      size,
      radius = 6,
      showRarityStripe = false,
      showProfPip = false,
      borderColor = 'rgba(255,255,255,0.12)',
      borderWidth = 1,
    } = opts || {};

    const prof = String(profession || '').toUpperCase();
    const profCol = PROF_COLORS[prof] || '#38bdf8';
    const rarCol = RARITY_COLORS[Number(rarity)] || RARITY_COLORS[6];
    const rec = charId ? requestAvatar(charId) : null;

    ctx.save();
    roundRect(ctx, x, y, size, size, radius);
    ctx.clip();

    if (rec && rec.status === 'loaded' && rec.img.naturalWidth > 0) {
      const iw = rec.img.naturalWidth;
      const ih = rec.img.naturalHeight;
      const side = Math.min(iw, ih);
      const sx = (iw - side) / 2;
      const sy = (ih - side) / 2;
      ctx.drawImage(rec.img, sx, sy, side, side, x, y, size, size);
    } else {
      const grad = ctx.createLinearGradient(x, y, x + size, y + size);
      grad.addColorStop(0, '#1e293b');
      grad.addColorStop(1, '#11161f');
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, size, size);

      ctx.globalAlpha = 0.24;
      ctx.fillStyle = profCol;
      ctx.beginPath();
      ctx.arc(x + size * 0.25, y + size * 0.22, size * 0.65, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      const label = String(nameZh || charId || '?').replace(/^char_\d+_/, '').slice(0, size >= 28 ? 2 : 1);
      ctx.font = `700 ${Math.max(8, Math.round(size * 0.36))}px ${FONT}`;
      ctx.fillStyle = '#e2e8f0';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, x + size / 2, y + size / 2 + 0.5);
    }

    if (showRarityStripe) {
      const sh = size >= 30 ? 2.5 : 2;
      ctx.fillStyle = rarCol;
      ctx.fillRect(x, y + size - sh, size, sh);
    }

    if (showProfPip && size >= 26) {
      ctx.fillStyle = '#0a0e14';
      ctx.beginPath();
      ctx.arc(x + 6, y + 6, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = profCol;
      ctx.beginPath();
      ctx.arc(x + 6, y + 6, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();

    if (borderColor && borderWidth > 0) {
      ctx.save();
      roundRect(ctx, x + borderWidth / 2, y + borderWidth / 2, size - borderWidth, size - borderWidth, radius);
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = borderWidth;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawSkillIcon(ctx, opts) {
    const {
      skillId = '',
      skillIndex = 1,
      x,
      y,
      size = 20,
      radius = 4,
      accentColor = '#10b981',
      borderColor = 'rgba(10, 14, 20, 0.92)',
      borderWidth = 1.5,
    } = opts || {};

    const rec = skillId ? requestSkillIcon(skillId) : null;

    ctx.save();
    roundRect(ctx, x, y, size, size, radius);
    ctx.clip();

    if (rec && rec.status === 'loaded' && rec.img.naturalWidth > 0) {
      ctx.drawImage(rec.img, x, y, size, size);
    } else {
      const grad = ctx.createLinearGradient(x, y, x + size, y + size);
      grad.addColorStop(0, '#1e2f3d');
      grad.addColorStop(1, '#0f1722');
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, size, size);
      ctx.fillStyle = accentColor;
      ctx.globalAlpha = 0.25;
      ctx.fillRect(x, y, size, size);
      ctx.globalAlpha = 1;
      ctx.font = `700 ${Math.max(8, Math.round(size * 0.48))}px ${MONO}`;
      ctx.fillStyle = '#e2f8ff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${skillIndex || 1}技`, x + size / 2, y + size / 2 + 0.5);
    }
    ctx.restore();

    if (borderColor && borderWidth > 0) {
      ctx.save();
      roundRect(ctx, x + borderWidth / 2, y + borderWidth / 2, size - borderWidth, size - borderWidth, radius);
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = borderWidth;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawEnemyIcon(ctx, opts) {
    const {
      enemyId = '',
      name = '',
      level = 'NORMAL',
      x,
      y,
      size = 24,
      circle = true,
      radius = 6,
      borderColor = null,
      borderWidth = 1.6,
    } = opts || {};

    const lv = String(level || 'NORMAL').toUpperCase();
    const lvCol = lv === 'BOSS' ? '#f43f5e' : (lv === 'ELITE' ? '#f59e0b' : '#fb7185');
    const bCol = borderColor || lvCol;
    const rec = enemyId ? requestEnemyIcon(enemyId) : null;

    ctx.save();
    if (circle) {
      ctx.beginPath();
      ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
      ctx.closePath();
    } else {
      roundRect(ctx, x, y, size, size, radius);
    }
    ctx.clip();

    if (rec && rec.status === 'loaded' && rec.img.naturalWidth > 0) {
      const iw = rec.img.naturalWidth;
      const ih = rec.img.naturalHeight;
      const side = Math.min(iw, ih);
      const sx = (iw - side) / 2;
      const sy = (ih - side) / 2;
      ctx.fillStyle = '#140c12';
      ctx.fillRect(x, y, size, size);
      ctx.drawImage(rec.img, sx, sy, side, side, x, y, size, size);
    } else {
      const grad = ctx.createLinearGradient(x, y, x + size, y + size);
      grad.addColorStop(0, lv === 'BOSS' ? '#4a1220' : (lv === 'ELITE' ? '#3d2410' : '#261722'));
      grad.addColorStop(1, '#100c12');
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, size, size);

      const ch = String(name || enemyId || '!').replace(/^萨卡兹/, '').slice(0, 1);
      ctx.font = `700 ${Math.max(8, Math.round(size * 0.44))}px ${FONT}`;
      ctx.fillStyle = '#fecdd3';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(ch, x + size / 2, y + size / 2 + 0.5);
    }
    ctx.restore();

    if (bCol && borderWidth > 0) {
      ctx.save();
      if (circle) {
        ctx.beginPath();
        ctx.arc(x + size / 2, y + size / 2, size / 2 - borderWidth / 2, 0, Math.PI * 2);
      } else {
        roundRect(ctx, x + borderWidth / 2, y + borderWidth / 2, size - borderWidth, size - borderWidth, radius);
      }
      ctx.strokeStyle = bCol;
      ctx.lineWidth = borderWidth;
      ctx.stroke();
      ctx.restore();
    }
  }

  const iconsApi = Object.freeze({
    avatarUrl,
    skillIconUrl,
    enemyIconUrl,
    bustCache,
    getCacheVersion: () => iconCacheVersion,
    request: requestAvatar,
    requestAvatar,
    requestSkillIcon,
    requestEnemyIcon,
    preload: preloadAvatars,
    preloadAvatars,
    preloadSkills,
    preloadEnemies,
    drawAvatar,
    drawSkillIcon,
    drawEnemyIcon,
    subscribe: (fn) => iconListeners.add(fn),
    unsubscribe: (fn) => iconListeners.delete(fn),
    PROF_COLORS,
    RARITY_COLORS,
  });

  window.MujicaIcons = iconsApi;
  window.MujicaAvatars = iconsApi;

  // ==================== Compact Icon-First 60fps Timeline Canvas ====================
  const C = {
    bg: '#0a0e14',
    gutter: '#0f141d',
    line: 'rgba(255, 255, 255, 0.06)',
    lineStrong: 'rgba(255, 255, 255, 0.12)',
    gridSoft: 'rgba(148, 163, 184, 0.05)',
    gridMajor: 'rgba(148, 163, 184, 0.11)',
    ink: '#edf2f7',
    ink2: '#94a3b8',
    ink3: '#5e6d82',
    cyan: '#38bdf8',
    cyanBright: '#5ce1ff',
    emerald: '#10b981',
    indigo: '#818cf8',
    violet: '#a78bfa',
    amber: '#f59e0b',
    crimson: '#f43f5e',
    gold: '#eab308',
  };

  function pad2(n) { return String(Math.floor(Math.max(0, n))).padStart(2, '0'); }
  function fmtClock(frame) {
    const f = Math.max(0, Math.round(Number(frame) || 0));
    const totalSec = Math.floor(f / FPS);
    return `${pad2(Math.floor(totalSec / 60))}:${pad2(totalSec % 60)}.${pad2(f % FPS)}`;
  }
  function clipText(ctx, text, maxW) {
    const s = String(text || '');
    if (ctx.measureText(s).width <= maxW) return s;
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(s.slice(0, mid) + '…').width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? s.slice(0, lo) + '…' : '';
  }

  class MujicaTimelineCanvas {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = opts || {};

      // Compact icon-first v3 proportions
      this.gutterW = 116;
      this.padLeft = 16;
      this.rulerH = 24;
      this.dpH = 38;
      this.waveH = 26;
      this.laneH = 38;

      this.pxPerSec = 26;
      this.scrollX = 0;
      this.scrollY = 0;

      // Unified interactive playhead (synced 1:1 with Top Tactical Map!)
      this.playheadFrame = 540;
      this.liveConnected = false;

      this.playbook = null;
      this.simResult = null;
      this.waveAnchors = [];
      this.aggroInversions = [];
      this.skillIdByUnit = new Map();
      this.selectedActionId = null;
      this.selectedUnitId = null;

      this.W = 800;
      this.H = 320;
      this.DPR = 1;

      this.hitboxes = [];
      this.hover = null;
      this.pan = null;
      this.scrubbing = false;
      this.dragAction = null; // { actionId, unitId, origFrame, currentFrame, startX, moved, kind, widthPx }
      this.dirty = true;
      this._raf = null;

      this._onIconLoad = () => { this.dirty = true; };
      window.MujicaIcons.subscribe(this._onIconLoad);

      this._bindEvents();
      this._observeResize();
      this._loop();
    }

    setData(payload) {
      if (!payload) return;
      if (payload.playbook !== undefined) {
        this.playbook = payload.playbook;
        const ops = this._operators();
        window.MujicaIcons.preloadAvatars(ops.map((o) => o.charId || o.presetId || o.unitId));
      }
      if (payload.skillIdByUnit !== undefined) {
        this.skillIdByUnit = payload.skillIdByUnit || new Map();
        window.MujicaIcons.preloadSkills([...this.skillIdByUnit.values()]);
      }
      if (payload.simResult !== undefined) this.simResult = payload.simResult;
      if (payload.waveAnchors !== undefined) {
        this.waveAnchors = payload.waveAnchors || [];
        window.MujicaIcons.preloadEnemies(this.waveAnchors.map((w) => w.enemyTypeId || w.enemyId));
      }
      if (payload.aggroInversions !== undefined) this.aggroInversions = payload.aggroInversions || [];
      if (payload.selectedActionId !== undefined) this.selectedActionId = payload.selectedActionId;
      if (payload.selectedUnitId !== undefined) this.selectedUnitId = payload.selectedUnitId;
      if (payload.playheadFrame !== undefined && Number.isFinite(Number(payload.playheadFrame))) {
        this.playheadFrame = Math.max(0, Number(payload.playheadFrame));
      }
      this.dirty = true;
    }

    setSelection(actionId, unitId) {
      if (actionId !== undefined) this.selectedActionId = actionId;
      if (unitId !== undefined) this.selectedUnitId = unitId;
      this.dirty = true;
    }

    setZoom(pxPerSec) {
      const clamped = Math.max(8, Math.min(140, Number(pxPerSec) || 26));
      if (clamped !== this.pxPerSec) {
        this.pxPerSec = clamped;
        this.dirty = true;
      }
    }

    setPlayhead(frame, liveConnected) {
      if (Number.isFinite(Number(frame))) {
        this.playheadFrame = Math.max(0, Number(frame));
      }
      if (liveConnected !== undefined) this.liveConnected = !!liveConnected;
      this.dirty = true;
    }

    setLivePlayhead(frame, connected) {
      this.setPlayhead(frame, connected);
    }

    fitToPlaybook() {
      const total = this._totalFrames();
      const availW = Math.max(220, this.W - this.gutterW - 44);
      const fit = Math.floor(availW / Math.max(10, total / FPS));
      this.pxPerSec = Math.max(10, Math.min(34, fit));
      this.scrollX = 0;
      this.scrollY = 0;
      this.dirty = true;
      if (this.opts.onZoomChange) this.opts.onZoomChange(Math.round(this.pxPerSec));
    }

    resetView() {
      this.fitToPlaybook();
    }

    _observeResize() {
      const doResize = () => {
        const rect = this.canvas.parentElement ? this.canvas.parentElement.getBoundingClientRect() : this.canvas.getBoundingClientRect();
        this.DPR = window.devicePixelRatio || 1;
        this.W = Math.max(200, Math.floor(rect.width));
        this.H = Math.max(140, Math.floor(rect.height));
        this.canvas.width = Math.round(this.W * this.DPR);
        this.canvas.height = Math.round(this.H * this.DPR);
        this.dirty = true;
      };
      doResize();
      if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
        this._ro = new ResizeObserver(doResize);
        this._ro.observe(this.canvas.parentElement);
      }
      window.addEventListener('resize', doResize);
    }

    _ppf() { return this.pxPerSec / FPS; }
    _xOf(frame) { return this.gutterW + this.padLeft + (frame - this.scrollX) * this._ppf(); }
    _frameOf(x) { return this.scrollX + (x - this.gutterW - this.padLeft) / this._ppf(); }

    _totalFrames() {
      const simF = this.simResult && Number(this.simResult.totalFrames);
      const maxWave = this.waveAnchors.reduce((m, w) => Math.max(m, Number(w.exitFrame || w.spawnFrame || 0)), 0);
      return Math.max(900, simF || 0, maxWave + 60);
    }

    _clampScroll() {
      const total = this._totalFrames();
      const viewFrames = Math.max(30, (this.W - this.gutterW) / this._ppf());
      const maxX = Math.max(0, total - viewFrames * 0.45);
      this.scrollX = Math.max(-24, Math.min(maxX, this.scrollX));

      const ops = this._operators();
      const bodyH = Math.max(40, this.H - (this.rulerH + this.dpH + this.waveH));
      const contentH = ops.length * this.laneH + 12;
      const maxY = Math.max(0, contentH - bodyH);
      this.scrollY = Math.max(0, Math.min(maxY, this.scrollY));
    }

    _operators() {
      const pb = this.playbook || {};
      return Array.isArray(pb.operators) && pb.operators.length
        ? pb.operators
        : (Array.isArray(pb.squad) ? pb.squad : []);
    }

    _skillIdFor(op, unitId) {
      if (this.skillIdByUnit && this.skillIdByUnit.has(unitId)) return this.skillIdByUnit.get(unitId);
      if (op && op.stats && op.stats.skillId) return op.stats.skillId;
      if (op && op.skill && op.skill.skillId) return op.skill.skillId;
      return '';
    }

    _scrubToX(x) {
      const f = Math.max(0, Math.min(this._totalFrames(), Math.round(this._frameOf(x))));
      this.playheadFrame = f;
      this.dirty = true;
      if (this.opts.onScrubPlayhead) this.opts.onScrubPlayhead(f);
    }

    _bindEvents() {
      const el = this.canvas;

      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const r = el.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;

        // 1) Ruler click or Playhead line grab -> Scrub Playhead directly!
        const playX = this._xOf(this.playheadFrame);
        const nearPlayhead = x >= this.gutterW && Math.abs(x - playX) <= 7;
        if ((y <= this.rulerH && x >= this.gutterW) || (nearPlayhead && y <= this.rulerH + this.dpH + this.waveH)) {
          this.scrubbing = true;
          this._scrubToX(x);
          el.setPointerCapture(e.pointerId);
          return;
        }

        // 2) Action pill/bar -> direct horizontal drag OR click select
        const hit = this._hitTest(x, y);
        if (hit && hit.kind === 'action' && hit.actionId) {
          this.selectedActionId = hit.actionId;
          this.selectedUnitId = hit.unitId || this.selectedUnitId;
          this.dragAction = {
            actionId: hit.actionId,
            unitId: hit.unitId,
            origFrame: Number(hit.frame || 0),
            currentFrame: Number(hit.frame || 0),
            startX: e.clientX,
            moved: false,
            x0: hit.x0,
            x1: hit.x1,
            y0: hit.y0,
            y1: hit.y1,
          };
          el.setPointerCapture(e.pointerId);
          this.dirty = true;
          return;
        }

        if (hit && hit.kind === 'gutter-lane') {
          this.selectedUnitId = hit.unitId;
          this.dirty = true;
          if (this.opts.onSelectUnit) this.opts.onSelectUnit(hit.unitId);
          return;
        }

        if (hit && hit.kind === 'lane') {
          this.selectedUnitId = hit.unitId;
          this.dirty = true;
          if (this.opts.onSelectUnit) this.opts.onSelectUnit(hit.unitId);
        }

        // 3) Near playhead anywhere in swimlanes -> scrub playhead
        if (nearPlayhead) {
          this.scrubbing = true;
          this._scrubToX(x);
          el.setPointerCapture(e.pointerId);
          return;
        }

        // 4) Background pan (or click without drag -> jump playhead!)
        this.pan = { x: e.clientX, y: e.clientY, localX: x, sx: this.scrollX, sy: this.scrollY, moved: false };
        el.setPointerCapture(e.pointerId);
      });

      el.addEventListener('pointermove', (e) => {
        const r = el.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;

        if (this.scrubbing) {
          this._scrubToX(x);
          el.style.cursor = 'ew-resize';
          return;
        }

        if (this.dragAction) {
          const dx = e.clientX - this.dragAction.startX;
          if (Math.abs(dx) > 4) this.dragAction.moved = true;
          if (this.dragAction.moved) {
            const df = Math.round(dx / this._ppf());
            this.dragAction.currentFrame = Math.max(0, this.dragAction.origFrame + df);
            el.style.cursor = 'grabbing';
            this.dirty = true;
          }
          return;
        }

        if (this.pan) {
          const dx = e.clientX - this.pan.x;
          const dy = e.clientY - this.pan.y;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.pan.moved = true;
          if (this.pan.moved) {
            this.scrollX = this.pan.sx - dx / this._ppf();
            this.scrollY = this.pan.sy - dy;
            this._clampScroll();
            el.style.cursor = 'grabbing';
            this.dirty = true;
          }
          return;
        }

        const hit = this._hitTest(x, y);
        const f = Math.max(0, Math.round(this._frameOf(x)));
        this.hover = x >= this.gutterW ? { x, y, frame: f, item: hit } : null;
        const playX = this._xOf(this.playheadFrame);
        if (x >= this.gutterW && (y <= this.rulerH || Math.abs(x - playX) <= 6)) {
          el.style.cursor = 'ew-resize';
        } else if (hit && hit.kind === 'action') {
          el.style.cursor = 'grab';
        } else if (hit && hit.kind === 'gutter-lane') {
          el.style.cursor = 'pointer';
        } else {
          el.style.cursor = x >= this.gutterW ? 'crosshair' : 'default';
        }
        this.dirty = true;
      });

      const endPointer = (e) => {
        if (this.scrubbing) {
          this.scrubbing = false;
          this.dirty = true;
          return;
        }
        if (this.dragAction) {
          const da = this.dragAction;
          this.dragAction = null;
          this.dirty = true;
          if (da.moved && da.currentFrame !== da.origFrame) {
            if (this.opts.onDragAction) {
              this.opts.onDragAction(da.actionId, da.currentFrame, da.currentFrame - da.origFrame);
            }
          } else if (this.opts.onSelectAction) {
            this.opts.onSelectAction(da.actionId, da.unitId);
          }
          return;
        }
        if (this.pan) {
          const wasMoved = this.pan.moved;
          const lx = this.pan.localX;
          this.pan = null;
          if (!wasMoved && lx >= this.gutterW && e && e.type === 'pointerup') {
            this._scrubToX(lx);
          }
        }
      };
      el.addEventListener('pointerup', endPointer);
      el.addEventListener('pointercancel', endPointer);
      el.addEventListener('pointerleave', () => {
        if (!this.scrubbing && !this.dragAction && !this.pan) {
          this.hover = null;
          this.dirty = true;
        }
      });

      el.addEventListener('dblclick', (e) => {
        const r = el.getBoundingClientRect();
        const hit = this._hitTest(e.clientX - r.left, e.clientY - r.top);
        if (hit && hit.kind === 'action' && hit.actionId && this.opts.onEditAction) {
          this.opts.onEditAction(hit.actionId, hit.unitId);
        }
      });

      el.addEventListener('wheel', (e) => {
        e.preventDefault();
        const r = el.getBoundingClientRect();
        const mx = e.clientX - r.left;
        if (e.ctrlKey) {
          const anchorF = this._frameOf(mx);
          const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
          this.pxPerSec = Math.max(8, Math.min(140, this.pxPerSec * factor));
          this.scrollX = anchorF - (mx - this.gutterW - this.padLeft) / this._ppf();
          this._clampScroll();
          if (this.opts.onZoomChange) this.opts.onZoomChange(Math.round(this.pxPerSec));
          this.dirty = true;
          return;
        }
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          this.scrollX += (d / this._ppf()) * 0.7;
        } else {
          const ops = this._operators();
          const bodyH = Math.max(40, this.H - (this.rulerH + this.dpH + this.waveH));
          if (ops.length * this.laneH > bodyH) this.scrollY += e.deltaY * 0.65;
          else this.scrollX += (e.deltaY / this._ppf()) * 0.6;
        }
        this._clampScroll();
        this.dirty = true;
      }, { passive: false });
    }

    _hitTest(x, y) {
      for (let i = this.hitboxes.length - 1; i >= 0; i--) {
        const b = this.hitboxes[i];
        if (x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1) return b;
      }
      return null;
    }

    _dpAtFrame(frame) {
      const curve = (this.simResult && this.simResult.dpCurve) || [];
      if (!curve.length) return null;
      let lo = 0;
      let hi = curve.length - 1;
      let ans = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (curve[mid].frame <= frame) { ans = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return curve[ans].dp;
    }

    _loop() {
      if (this.dirty) {
        this.dirty = false;
        this.draw();
      }
      this._raf = requestAnimationFrame(() => this._loop());
    }

    destroy() {
      if (this._raf) cancelAnimationFrame(this._raf);
      if (this._ro) this._ro.disconnect();
      window.MujicaIcons.unsubscribe(this._onIconLoad);
    }

    // ------------------------------------------------------------------------
    // Main Draw Pass
    // ------------------------------------------------------------------------
    draw() {
      const ctx = this.ctx;
      const W = this.W;
      const H = this.H;
      const gw = this.gutterW;

      ctx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, W, H);

      this.hitboxes = [];
      this._clampScroll();

      const fMin = Math.floor(this._frameOf(gw)) - 15;
      const fMax = Math.ceil(this._frameOf(W)) + 15;

      const dpY = this.rulerH;
      const waveY = dpY + this.dpH;
      const lanesY = waveY + this.waveH;
      const lanesH = Math.max(40, H - lanesY);

      const secStep = this.pxPerSec >= 60 ? 1 : (this.pxPerSec >= 30 ? 2 : (this.pxPerSec >= 16 ? 5 : 10));
      const frameStep = secStep * FPS;

      ctx.save();
      ctx.beginPath();
      ctx.rect(gw, 0, W - gw, H);
      ctx.clip();

      // 1) Calm Vertical Time Gridlines
      for (let f = Math.max(0, Math.floor(fMin / frameStep) * frameStep); f <= fMax; f += frameStep) {
        const x = Math.round(this._xOf(f)) + 0.5;
        if (x < gw) continue;
        ctx.strokeStyle = (f % (frameStep * 2) === 0) ? C.gridMajor : C.gridSoft;
        ctx.beginPath();
        ctx.moveTo(x, this.rulerH);
        ctx.lineTo(x, H);
        ctx.stroke();
      }

      // 2) Full-Height Crimson Control Gap Overlays (>=1f)
      const gaps = (this.simResult && this.simResult.controlGaps) || [];
      for (const g of gaps) {
        const x0 = this._xOf(g.startFrame);
        const x1 = Math.max(x0 + 4, this._xOf(g.endFrame));
        if (x1 < gw || x0 > W) continue;
        ctx.fillStyle = 'rgba(244, 63, 94, 0.16)';
        ctx.fillRect(x0, dpY, x1 - x0, H - dpY);
        ctx.strokeStyle = 'rgba(244, 63, 94, 0.85)';
        ctx.beginPath();
        ctx.moveTo(x0 + 0.5, dpY);
        ctx.lineTo(x0 + 0.5, H);
        ctx.stroke();

        const lbl = `脱控 ${g.frames}帧`;
        ctx.font = `700 9.5px ${FONT}`;
        const tw = ctx.measureText(lbl).width + 10;
        ctx.fillStyle = C.crimson;
        roundRect(ctx, x0 + 3, waveY + 4, tw, 16, 4);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(lbl, x0 + 8, waveY + 12);
        this.hitboxes.push({
          kind: 'gap', x0, x1: Math.max(x1, x0 + tw + 4), y0: dpY, y1: H,
          label: `脱控 ${g.frames}帧 (${g.startFrame}→${g.endFrame}帧) ${g.enemyId || ''}`,
        });
      }

      // 3) Compact 38px DP Curve Ribbon
      this._drawDpTrack(ctx, gw, dpY, W - gw, this.dpH);

      // 4) Compact 26px Enemy Wave Portrait Strip (Real 20x20 Enemy Portraits!)
      this._drawWaveTrack(ctx, gw, waveY, W - gw, this.waveH, fMin, fMax);

      // 5) Compact 38px Icon-First Operator Swimlanes (22x22 Real Skill Icons!)
      ctx.save();
      ctx.beginPath();
      ctx.rect(gw, lanesY, W - gw, lanesH);
      ctx.clip();
      this._drawSwimlanes(ctx, gw, lanesY, W - gw, lanesH);
      ctx.restore();

      // 6) Diagnostic Badges
      this._drawDiagnosticBadges(ctx, gw, lanesY, W - gw);

      // 7) Live Drag Action Ghost Preview
      if (this.dragAction && this.dragAction.moved) {
        this._drawDragGhost(ctx);
      }

      // 8) Hover Crosshair
      if (this.hover && this.hover.x >= gw && !this.scrubbing) {
        const hx = Math.round(this.hover.x) + 0.5;
        ctx.strokeStyle = 'rgba(237, 242, 247, 0.2)';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(hx, this.rulerH);
        ctx.lineTo(hx, H);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 9) Unified Draggable Playhead Line (Synced 1:1 with Big Map Above!)
      this._drawPlayheadLine(ctx, gw, W, H);

      ctx.restore(); // end main timeline clip

      // 10) Ruler Bar + Draggable Playhead Handle
      this._drawRuler(ctx, gw, W, fMin, fMax, frameStep);

      // 11) Compact 116px Left Frozen Gutter
      this._drawGutter(ctx, gw, dpY, waveY, lanesY, lanesH);

      // 12) Floating Hover Tooltip
      if (this.hover && this.hover.x >= gw && !this.dragAction) {
        this._drawHoverTooltip(ctx, W, H);
      }
    }

    _drawPlayheadLine(ctx, gw, W, H) {
      const lx = Math.round(this._xOf(this.playheadFrame)) + 0.5;
      if (lx < gw - 2 || lx > W + 2) return;
      ctx.save();
      ctx.strokeStyle = C.cyanBright;
      ctx.lineWidth = 1.8;
      ctx.shadowColor = 'rgba(92, 225, 255, 0.72)';
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(lx, this.rulerH);
      ctx.lineTo(lx, H);
      ctx.stroke();
      ctx.restore();
    }

    _computeDragConstraints(da) {
      const ops = this._operators();
      const op = ops.find((o) => (o.unitId || o.charId) === da.unitId) || {};
      const st = op.stats || {};
      const act = ((this.playbook && this.playbook.actions) || []).find((a) => a.id === da.actionId) || {};
      const tl = (this.simResult && this.simResult.compiledTimeline) || [];
      const out = { kind: act.action || 'skill', banStart: null, banEnd: null, readyFrame: null, warnText: null, okText: null, isInvalid: false };

      if (out.kind === 'skill') {
        const spCost = Number((op.skill && op.skill.spCost) != null ? op.skill.spCost : (st.spCost != null ? st.spCost : 30));
        const spInit = Number((op.skill && op.skill.spInit) != null ? op.skill.spInit : (st.spInit != null ? st.spInit : 0));
        // Find most recent deploy / previous skill end before origFrame for this unit
        let lastDep = -1;
        let lastSkEnd = -1;
        for (const ev of tl) {
          if (ev.unitId !== da.unitId || ev.frame >= da.origFrame) continue;
          if (ev.action === 'deploy') lastDep = Math.max(lastDep, ev.frame);
          if (ev.action === 'skill_end') lastSkEnd = Math.max(lastSkEnd, ev.frame);
        }
        if (lastSkEnd > lastDep && lastSkEnd >= 0) {
          out.banStart = lastSkEnd;
          out.readyFrame = Math.round(lastSkEnd + Math.max(0, spCost) * FPS);
          out.banEnd = out.readyFrame;
        } else if (lastDep >= 0) {
          out.banStart = lastDep;
          out.readyFrame = Math.round(lastDep + Math.max(0, spCost - spInit) * FPS);
          out.banEnd = out.readyFrame;
        }
        if (out.readyFrame != null) {
          const diff = da.currentFrame - out.readyFrame;
          if (diff < 0) {
            out.isInvalid = true;
            out.warnText = `差${-diff}帧满技力`;
          } else {
            out.okText = `技力充裕 +${diff}帧`;
          }
        }
      } else if (out.kind === 'deploy') {
        const respawnSec = Number(st.respawnTime != null ? st.respawnTime : 70);
        let lastRet = -1;
        for (const ev of tl) {
          if (ev.unitId === da.unitId && ev.action === 'retreat' && ev.frame < da.origFrame) {
            lastRet = Math.max(lastRet, ev.frame);
          }
        }
        if (lastRet >= 0) {
          out.banStart = lastRet;
          out.banEnd = Math.round(lastRet + respawnSec * FPS);
          if (da.currentFrame < out.banEnd) {
            out.isInvalid = true;
            out.warnText = `再部署冷却中(差${out.banEnd - da.currentFrame}帧)`;
          }
        }
        const needCost = Number(st.baseDeployCost != null ? st.baseDeployCost : (st.cost != null ? st.cost : 10));
        const curDp = this._dpAtFrame(da.currentFrame);
        const curve = (this.simResult && this.simResult.dpCurve) || [];
        const firstAffordable = curve.find((p) => p.dp >= needCost && (out.banEnd == null || p.frame >= out.banEnd));
        if (firstAffordable) out.readyFrame = firstAffordable.frame;
        if (curDp != null) {
          if (curDp < needCost) {
            out.isInvalid = true;
            out.warnText = `${curDp}费/需${needCost}费 (缺${needCost - curDp}费)`;
          } else if (!out.isInvalid) {
            out.okText = `${curDp}费/需${needCost}费 (余+${curDp - needCost})`;
          }
        }
      }
      return out;
    }

    _drawDragGhost(ctx) {
      const da = this.dragAction;
      const dx = (da.currentFrame - da.origFrame) * this._ppf();
      const gx0 = da.x0 + dx;
      const gw = Math.max(22, da.x1 - da.x0);
      const gy0 = da.y0;
      const gh = Math.max(18, da.y1 - da.y0);
      const info = this._computeDragConstraints(da);

      ctx.save();

      // 1) Cooldown / SP-charge red-hatched forbidden ghost band on this operator's lane
      if (info.banStart != null && info.banEnd != null && info.banEnd > info.banStart) {
        const bx0 = Math.max(this.gutterW, this._xOf(info.banStart));
        const bx1 = Math.min(this.W, this._xOf(info.banEnd));
        if (bx1 > bx0) {
          ctx.fillStyle = 'rgba(244, 63, 94, 0.14)';
          ctx.fillRect(bx0, gy0 - 3, bx1 - bx0, gh + 6);
          ctx.strokeStyle = 'rgba(244, 63, 94, 0.35)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          for (let sx = bx0 - gh; sx < bx1; sx += 8) {
            ctx.moveTo(Math.max(bx0, sx), gy0 - 3);
            ctx.lineTo(Math.min(bx1, sx + gh + 6), gy0 + gh + 3);
          }
          ctx.stroke();
        }
      }

      // 2) Green readiness line (SP ready / DP affordable frame)
      if (info.readyFrame != null) {
        const rx = Math.round(this._xOf(info.readyFrame)) + 0.5;
        if (rx >= this.gutterW && rx <= this.W) {
          ctx.strokeStyle = 'rgba(52, 211, 153, 0.92)';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([3, 2]);
          ctx.beginPath();
          ctx.moveTo(rx, this.rulerH);
          ctx.lineTo(rx, this.H);
          ctx.stroke();
          ctx.setLineDash([]);

          const rLbl = `${info.kind === 'deploy' ? '够费' : '技力满'} ${info.readyFrame}帧`;
          ctx.font = `700 9.5px ${MONO}`;
          const rtw = ctx.measureText(rLbl).width + 10;
          const rbx = Math.max(this.gutterW + 4, Math.min(this.W - rtw - 6, rx - rtw / 2));
          ctx.fillStyle = 'rgba(6, 42, 34, 0.94)';
          ctx.strokeStyle = 'rgba(52, 211, 153, 0.85)';
          roundRect(ctx, rbx, this.rulerH + 2, rtw, 16, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#a7f3d0';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(rLbl, rbx + 5, this.rulerH + 10);
        }
      }

      // 3) Dragged node ghost box (crimson alert when violating SP/DP/redeploy, bright cyan when valid)
      ctx.fillStyle = info.isInvalid ? 'rgba(244, 63, 94, 0.30)' : 'rgba(92, 225, 255, 0.28)';
      ctx.strokeStyle = info.isInvalid ? '#fb7185' : '#5ce1ff';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([4, 2]);
      roundRect(ctx, gx0, gy0, gw, gh, 6);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);

      const delta = da.currentFrame - da.origFrame;
      const tail = info.warnText ? ` · ⚠ ${info.warnText}` : (info.okText ? ` · ✓ ${info.okText}` : '');
      const lbl = `${da.currentFrame}帧 (${delta >= 0 ? '+' : ''}${delta}帧)${tail}`;
      ctx.font = `700 10px ${MONO}`;
      const tw = ctx.measureText(lbl).width + 14;
      const bx = Math.max(this.gutterW + 6, Math.min(this.W - tw - 8, gx0));
      const by = Math.max(this.rulerH + 22, gy0 - 22);
      ctx.fillStyle = info.isInvalid ? '#2b0b14' : '#071b29';
      ctx.strokeStyle = info.isInvalid ? '#fb7185' : '#5ce1ff';
      ctx.lineWidth = 1;
      roundRect(ctx, bx, by, tw, 18, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = info.isInvalid ? '#ffe4e6' : '#e0f7ff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(lbl, bx + 7, by + 9.5);
      ctx.restore();
    }

    _drawRuler(ctx, gw, W, fMin, fMax, frameStep) {
      ctx.fillStyle = '#0e131c';
      ctx.fillRect(gw, 0, W - gw, this.rulerH);
      ctx.strokeStyle = C.line;
      ctx.beginPath();
      ctx.moveTo(gw, this.rulerH + 0.5);
      ctx.lineTo(W, this.rulerH + 0.5);
      ctx.stroke();

      ctx.save();
      ctx.beginPath();
      ctx.rect(gw, 0, W - gw, this.rulerH);
      ctx.clip();

      ctx.font = `10px ${MONO}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const minor = frameStep >= 300 ? 60 : (frameStep >= 150 ? 30 : (frameStep >= 60 ? 15 : 6));
      for (let f = Math.max(0, Math.floor(fMin / minor) * minor); f <= fMax; f += minor) {
        const x = Math.round(this._xOf(f)) + 0.5;
        if (x < gw) continue;
        const major = f % frameStep === 0;
        ctx.strokeStyle = major ? 'rgba(148, 163, 184, 0.42)' : 'rgba(148, 163, 184, 0.16)';
        ctx.beginPath();
        ctx.moveTo(x, this.rulerH - (major ? 8 : 4));
        ctx.lineTo(x, this.rulerH);
        ctx.stroke();
        if (major) {
          ctx.fillStyle = C.ink2;
          const sec = Math.floor(f / FPS);
          ctx.fillText(`${pad2(Math.floor(sec / 60))}:${pad2(sec % 60)}  ${f}帧`, x + 5, 10.5);
        }
      }

      // Playhead Draggable Handle Pill right inside the ruler
      const lx = Math.round(this._xOf(this.playheadFrame)) + 0.5;
      if (lx >= gw - 20 && lx <= W + 20) {
        const tag = `${this.liveConnected ? '实时 ' : ''}${Math.round(this.playheadFrame)}帧`;
        ctx.font = `700 9.5px ${MONO}`;
        const tw = ctx.measureText(tag).width + 12;
        const hx = Math.max(gw + 2, Math.min(W - tw - 2, lx - tw / 2));

        // Pointer triangle at exact lx
        ctx.fillStyle = C.cyanBright;
        ctx.beginPath();
        ctx.moveTo(lx, this.rulerH);
        ctx.lineTo(lx - 5, this.rulerH - 6);
        ctx.lineTo(lx + 5, this.rulerH - 6);
        ctx.closePath();
        ctx.fill();

        roundRect(ctx, hx, 2, tw, 16, 4);
        ctx.fill();
        ctx.strokeStyle = '#071019';
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.fillStyle = '#031521';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, hx + tw / 2, 10.5);
      }

      ctx.restore();
    }

    _drawDpTrack(ctx, gx, y, w, h) {
      ctx.fillStyle = 'rgba(17, 22, 31, 0.42)';
      ctx.fillRect(gx, y, w, h);
      ctx.strokeStyle = C.line;
      ctx.beginPath();
      ctx.moveTo(gx, y + h + 0.5);
      ctx.lineTo(gx + w, y + h + 0.5);
      ctx.stroke();

      const curve = (this.simResult && this.simResult.dpCurve) || [];
      const maxDp = Math.max(30, curve.reduce((m, p) => Math.max(m, Number(p.dp || 0)), 0) + 6);
      const padTop = 5;
      const padBot = 6;
      const plotH = h - padTop - padBot;
      const yOfDp = (dp) => y + padTop + plotH * (1 - Math.max(0, Math.min(maxDp, dp)) / maxDp);

      const y0 = Math.round(yOfDp(0)) + 0.5;
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.34)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(gx, y0);
      ctx.lineTo(gx + w, y0);
      ctx.stroke();
      ctx.setLineDash([]);

      if (curve.length) {
        const endF = Math.max(this._totalFrames(), curve[curve.length - 1].frame + 30);
        const ex = this._xOf(endF);

        ctx.beginPath();
        let prevY = yOfDp(curve[0].dp);
        ctx.moveTo(this._xOf(curve[0].frame), y0);
        ctx.lineTo(this._xOf(curve[0].frame), prevY);
        for (let i = 1; i < curve.length; i++) {
          const px = this._xOf(curve[i].frame);
          const py = yOfDp(curve[i].dp);
          ctx.lineTo(px, prevY);
          ctx.lineTo(px, py);
          prevY = py;
        }
        ctx.lineTo(ex, prevY);
        ctx.lineTo(ex, y0);
        ctx.closePath();

        const grad = ctx.createLinearGradient(0, y, 0, y + h);
        grad.addColorStop(0, 'rgba(56, 189, 248, 0.25)');
        grad.addColorStop(1, 'rgba(56, 189, 248, 0.02)');
        ctx.fillStyle = grad;
        ctx.fill();

        ctx.beginPath();
        prevY = yOfDp(curve[0].dp);
        ctx.moveTo(this._xOf(curve[0].frame), prevY);
        for (let i = 1; i < curve.length; i++) {
          const px = this._xOf(curve[i].frame);
          const py = yOfDp(curve[i].dp);
          ctx.lineTo(px, prevY);
          ctx.lineTo(px, py);
          prevY = py;
        }
        ctx.lineTo(ex, prevY);
        ctx.strokeStyle = C.cyan;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineWidth = 1;

        // Playhead dot on DP curve
        const pDp = this._dpAtFrame(this.playheadFrame);
        const px = this._xOf(this.playheadFrame);
        if (pDp != null && px >= gx && px <= gx + w) {
          ctx.fillStyle = C.cyanBright;
          ctx.beginPath();
          ctx.arc(px, yOfDp(pDp), 3, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      const viols = (this.simResult && this.simResult.violations) || [];
      for (const v of viols) {
        if (v.type !== 'DP_SHORTFALL') continue;
        const vx = this._xOf(v.frame);
        if (vx < gx || vx > gx + w) continue;
        ctx.fillStyle = C.crimson;
        ctx.beginPath();
        ctx.arc(vx, y0 - 3, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    _drawWaveTrack(ctx, gx, y, w, h, fMin, fMax) {
      ctx.fillStyle = 'rgba(13, 18, 26, 0.78)';
      ctx.fillRect(gx, y, w, h);
      ctx.strokeStyle = C.line;
      ctx.beginPath();
      ctx.moveTo(gx, y + h + 0.5);
      ctx.lineTo(gx + w, y + h + 0.5);
      ctx.stroke();

      const mid = y + h / 2;
      const iconSize = 20;

      // Subtle travel lines first
      for (const a of this.waveAnchors) {
        const sf = Number(a.spawnFrame || 0);
        if (sf < fMin - 120 || sf > fMax + 120) continue;
        const x = this._xOf(sf);
        const lv = String(a.level || 'NORMAL').toUpperCase();
        if (Number.isFinite(a.exitFrame) && a.exitFrame > sf) {
          const ex = this._xOf(a.exitFrame);
          ctx.strokeStyle = lv === 'BOSS'
            ? 'rgba(244,63,94,0.34)'
            : (lv === 'ELITE' ? 'rgba(245,158,11,0.24)' : 'rgba(148,163,184,0.16)');
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(x, mid);
          ctx.lineTo(ex, mid);
          ctx.stroke();
          ctx.lineWidth = 1;
        }
      }

      // Real 20x20 Enemy Portraits stamped right at their spawn frames (zero messy text overlap!)
      let lastDrawnX = -Infinity;
      for (const a of this.waveAnchors) {
        const sf = Number(a.spawnFrame || 0);
        if (sf < fMin - 60 || sf > fMax + 60) continue;
        const rawX = this._xOf(sf);
        const drawX = (rawX - lastDrawnX < 18) ? lastDrawnX + 18 : rawX;
        lastDrawnX = drawX;

        const lv = String(a.level || 'NORMAL').toUpperCase();
        const eid = a.enemyTypeId || a.enemyId || '';
        const ix = Math.round(drawX - iconSize / 2);
        const iy = Math.round(mid - iconSize / 2);

        // Subtle spawn tick at exact frame if nudged
        if (Math.abs(drawX - rawX) > 2) {
          ctx.strokeStyle = 'rgba(244, 63, 94, 0.45)';
          ctx.beginPath();
          ctx.moveTo(rawX, y + h - 4);
          ctx.lineTo(drawX, mid);
          ctx.stroke();
        }

        window.MujicaIcons.drawEnemyIcon(ctx, {
          enemyId: eid,
          name: a.label || eid,
          level: lv,
          x: ix,
          y: iy,
          size: iconSize,
          circle: true,
          borderWidth: lv === 'BOSS' ? 2 : 1.5,
        });

        this.hitboxes.push({
          kind: 'wave',
          x0: ix - 2,
          x1: ix + iconSize + 2,
          y0: y + 1,
          y1: y + h - 1,
          label: `${a.label || eid} · 出怪 F${sf} (${fmtClock(sf)})${Number.isFinite(a.exitFrame) ? ` → 终点 F${a.exitFrame}` : ''}`,
        });
      }

      // Key kill / burst / boss phase markers along wave strip
      const tl = (this.simResult && this.simResult.compiledTimeline) || [];
      for (const ev of tl) {
        if (!['boss_phase_break', 'enemy_killed', 'enemy_leaked', 'element_burst'].includes(ev.action)) continue;
        const x = this._xOf(ev.frame);
        if (x < gx - 20 || x > gx + w + 20) continue;
        const col = ev.action === 'enemy_leaked' ? C.crimson
          : (ev.action === 'boss_phase_break' ? C.amber
            : (ev.action === 'element_burst' ? C.violet : C.emerald));
        ctx.fillStyle = col;
        ctx.fillRect(x - 1, y + 2, 2, h - 4);
      }
    }

    _drawSwimlanes(ctx, gx, topY, w, h) {
      const ops = this._operators();
      const tl = (this.simResult && this.simResult.compiledTimeline) || [];
      const actions = (this.playbook && this.playbook.actions) || [];
      const actionById = new Map(actions.map((a) => [a.id, a]));
      const totalF = this._totalFrames();

      const byUnit = new Map();
      for (const ev of tl) {
        if (!ev.unitId) continue;
        if (!byUnit.has(ev.unitId)) byUnit.set(ev.unitId, []);
        byUnit.get(ev.unitId).push(ev);
      }

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';

      ops.forEach((op, idx) => {
        const unitId = op.unitId || op.charId || `U${idx + 1}`;
        const charId = op.charId || op.presetId || unitId;
        const prof = String(op.profession || (op.stats && op.stats.profession) || '').toUpperCase();
        const rarity = Number(op.rarity || (op.stats && op.stats.rarity) || 6);
        const skillId = this._skillIdFor(op, unitId);
        const skillIndex = (op.build && op.build.skillIndex) || op.skillIndex || 1;
        const ly = topY + idx * this.laneH - this.scrollY;
        if (ly + this.laneH < topY || ly > topY + h) return;

        // Calm lane surface
        ctx.fillStyle = this.selectedUnitId === unitId
          ? 'rgba(56, 189, 248, 0.08)'
          : (idx % 2 === 0 ? 'rgba(17, 22, 31, 0.34)' : 'rgba(10, 14, 20, 0.22)');
        ctx.fillRect(gx, ly, w, this.laneH);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
        ctx.beginPath();
        ctx.moveTo(gx, ly + this.laneH + 0.5);
        ctx.lineTo(gx + w, ly + this.laneH + 0.5);
        ctx.stroke();

        this.hitboxes.push({ kind: 'lane', unitId, x0: gx, x1: gx + w, y0: ly, y1: ly + this.laneH });

        const events = byUnit.get(unitId) || [];
        const barY = ly + 7;
        const barH = 24;
        const midY = ly + this.laneH / 2;

        // 1) Presence bar (deploy -> retreat or end)
        let depStart = null;
        for (const ev of events) {
          if (ev.action === 'deploy') depStart = ev.frame;
          else if (ev.action === 'retreat' && depStart != null) {
            this._drawPresenceBar(ctx, this._xOf(depStart), this._xOf(ev.frame), barY + 4, barH - 8);
            depStart = null;
          }
        }
        if (depStart != null) {
          this._drawPresenceBar(ctx, this._xOf(depStart), this._xOf(totalF), barY + 4, barH - 8);
        }

        // 2) Skill duration spans (22x22 REAL SKILL ICON + short duration!)
        let skillStartEv = null;
        for (const ev of events) {
          if (ev.action === 'skill' || ev.action === 'auto_skill') {
            const detail = String(ev.detail || '');
            const isPerm = detail.includes('PERMANENT');
            const isStrike = detail.includes('POWER_STRIKE');
            const isInstant = detail.includes('INSTANT');
            if (isInstant || isStrike) {
              const x = this._xOf(ev.frame);
              const act = ev.actionId ? actionById.get(ev.actionId) : null;
              const sel = ev.actionId && ev.actionId === this.selectedActionId;
              const col = isStrike ? C.amber : C.violet;
              const sz = 22;
              const ix = Math.round(x - sz / 2);
              const iy = Math.round(midY - sz / 2);

              window.MujicaIcons.drawSkillIcon(ctx, {
                skillId,
                skillIndex,
                x: ix,
                y: iy,
                size: sz,
                radius: 5,
                accentColor: col,
                borderColor: sel ? '#ffffff' : col,
                borderWidth: sel ? 2 : 1.5,
              });
              if (act && act.autoPause) this._drawAutoPausePin(ctx, x, ly + 2);
              const sName = String(ev.detail || '').replace(/\s*\([^)]*\).*$/, '').trim();
              this.hitboxes.push({
                kind: 'action', actionId: ev.actionId, unitId, frame: ev.frame,
                x0: ix - 1, x1: ix + sz + 1, y0: iy - 1, y1: iy + sz + 1,
                label: `${op.nameZh || unitId} S${skillIndex} ${sName || (isStrike ? '强击' : '充能瞬发')} @F${ev.frame} (${fmtClock(ev.frame)})`,
              });
            } else {
              skillStartEv = { ev, isPerm };
            }
          } else if (ev.action === 'skill_end' && skillStartEv) {
            this._drawSkillSpan(ctx, op, unitId, skillId, skillIndex, skillStartEv.ev, ev.frame, skillStartEv.isPerm, ly, barY, barH, actionById);
            skillStartEv = null;
          } else if (ev.action === 'friendly_control') {
            const m = /until\s+(\d+)/.exec(String(ev.detail || ''));
            const endF = m ? Number(m[1]) : Math.min(totalF, ev.frame + 150);
            const x0 = this._xOf(ev.frame);
            const x1 = Math.max(x0 + 20, this._xOf(endF));
            ctx.save();
            ctx.fillStyle = 'rgba(245, 158, 11, 0.20)';
            roundRect(ctx, x0, barY, x1 - x0, barH, 5);
            ctx.fill();
            ctx.clip();
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.5)';
            for (let sx = x0 - 20; sx < x1 + 20; sx += 8) {
              ctx.beginPath();
              ctx.moveTo(sx, barY + barH + 3);
              ctx.lineTo(sx + 10, barY - 2);
              ctx.stroke();
            }
            ctx.restore();
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.78)';
            roundRect(ctx, x0, barY, x1 - x0, barH, 5);
            ctx.stroke();
            if (x1 - x0 > 46) {
              ctx.font = `700 9.5px ${FONT}`;
              ctx.fillStyle = '#fef3c7';
              ctx.fillText('沉睡 0阻', x0 + 6, midY + 0.5);
            }
          }
        }
        if (skillStartEv) {
          this._drawSkillSpan(ctx, op, unitId, skillId, skillIndex, skillStartEv.ev, totalF, skillStartEv.isPerm, ly, barY, barH, actionById);
        }

        // 3) Point events: Deploy pill (18x18 mini avatar + -cost), Retreat pill, Teleport dot
        for (const ev of events) {
          const x = this._xOf(ev.frame);
          if (x < gx - 60 || x > gx + w + 60) continue;
          const act = ev.actionId ? actionById.get(ev.actionId) : null;
          const sel = ev.actionId && ev.actionId === this.selectedActionId;

          if (ev.action === 'deploy') {
            const costStr = ev.cost != null ? `-${ev.cost}` : '下';
            ctx.font = `700 9.5px ${MONO}`;
            const tagW = ctx.measureText(costStr).width;
            const pillW = 22 + tagW + 7;
            const pillH = 22;
            const px = x - 11;
            const py = midY - pillH / 2;

            ctx.fillStyle = sel ? 'rgba(56, 189, 248, 0.36)' : 'rgba(21, 31, 47, 0.96)';
            ctx.strokeStyle = sel ? '#ffffff' : 'rgba(56, 189, 248, 0.78)';
            ctx.lineWidth = sel ? 1.8 : 1.1;
            roundRect(ctx, px, py, pillW, pillH, 6);
            ctx.fill();
            ctx.stroke();
            ctx.lineWidth = 1;

            // Crisp 18x18 mini operator portrait stamped on deploy pill
            window.MujicaIcons.drawAvatar(ctx, {
              charId,
              nameZh: op.nameZh || unitId,
              profession: prof,
              rarity,
              x: px + 2,
              y: py + 2,
              size: 18,
              radius: 4,
              borderColor: null,
            });

            ctx.fillStyle = '#bae6fd';
            ctx.font = `700 9.5px ${MONO}`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(costStr, px + 23, midY + 0.5);

            if (act && act.autoPause) this._drawAutoPausePin(ctx, x, ly + 2);
            this.hitboxes.push({
              kind: 'action', actionId: ev.actionId, unitId, frame: ev.frame,
              x0: px, x1: px + pillW, y0: py - 2, y1: py + pillH + 2,
              label: `${op.nameZh || unitId} 部署 @${ev.frame}帧 (${fmtClock(ev.frame)}) 耗${ev.cost}费 · 余${ev.dpAfter}费`,
            });
          } else if (ev.action === 'retreat') {
            const retStr = `撤+${ev.refund != null ? ev.refund : 0}`;
            ctx.font = `700 9.5px ${MONO}`;
            const pw = ctx.measureText(retStr).width + 10;
            const ph = 18;
            const px = x - 5;
            const py = midY - ph / 2;
            ctx.fillStyle = sel ? '#475569' : 'rgba(30, 41, 59, 0.94)';
            ctx.strokeStyle = sel ? '#fff' : 'rgba(148, 163, 184, 0.55)';
            roundRect(ctx, px, py, pw, ph, 5);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = '#cbd5e1';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(retStr, px + 5, midY + 0.5);
            if (act && act.autoPause) this._drawAutoPausePin(ctx, x, ly + 2);
            this.hitboxes.push({
              kind: 'action', actionId: ev.actionId, unitId, frame: ev.frame,
              x0: px, x1: px + pw, y0: py - 2, y1: py + ph + 2,
              label: `${op.nameZh || unitId} 撤退 @${ev.frame}帧 (${fmtClock(ev.frame)}) 返+${ev.refund}费`,
            });
          } else if (ev.action === 'teleport_pull' || ev.action === 'teleport_return') {
            ctx.fillStyle = C.gold;
            ctx.beginPath();
            ctx.arc(x, midY, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#0a0e14';
            ctx.lineWidth = 1.3;
            ctx.stroke();
            ctx.lineWidth = 1;
            this.hitboxes.push({
              kind: 'action', actionId: ev.actionId, unitId, frame: ev.frame,
              x0: x - 6, x1: x + 6, y0: midY - 6, y1: midY + 6,
              label: `${op.nameZh || unitId} 位移传送 @F${ev.frame}: ${ev.detail || ''}`,
            });
          }
        }
      });
    }

    _drawPresenceBar(ctx, x0, x1, y, h) {
      const w = Math.max(6, x1 - x0);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.07)';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.16)';
      roundRect(ctx, x0, y, w, h, 4);
      ctx.fill();
      ctx.stroke();
    }

    _drawSkillSpan(ctx, op, unitId, skillId, skillIndex, startEv, endFrame, isPerm, ly, barY, barH, actionById) {
      const x0 = this._xOf(startEv.frame);
      const x1 = Math.max(x0 + 26, this._xOf(endFrame));
      const bw = x1 - x0;
      const act = startEv.actionId ? actionById.get(startEv.actionId) : null;
      const sel = startEv.actionId && startEv.actionId === this.selectedActionId;

      const grad = ctx.createLinearGradient(x0, barY, x1, barY);
      if (isPerm) {
        grad.addColorStop(0, 'rgba(129, 140, 248, 0.42)');
        grad.addColorStop(1, 'rgba(99, 102, 241, 0.18)');
      } else {
        grad.addColorStop(0, 'rgba(16, 185, 129, 0.40)');
        grad.addColorStop(1, 'rgba(16, 185, 129, 0.15)');
      }
      ctx.fillStyle = grad;
      ctx.strokeStyle = sel ? '#ffffff' : (isPerm ? 'rgba(129, 140, 248, 0.88)' : 'rgba(16, 185, 129, 0.88)');
      ctx.lineWidth = sel ? 2 : 1.1;
      roundRect(ctx, x0, barY, bw, barH, 6);
      ctx.fill();
      ctx.stroke();
      ctx.lineWidth = 1;

      // Crisp 22x22 REAL SKILL ICON anchored on the left edge of the skill bar!
      window.MujicaIcons.drawSkillIcon(ctx, {
        skillId,
        skillIndex,
        x: x0 + 1,
        y: barY + 1,
        size: 22,
        radius: 5,
        accentColor: isPerm ? C.indigo : C.emerald,
        borderColor: 'rgba(10,14,20,0.75)',
        borderWidth: 1,
      });

      // Crisp ultra-short duration tag ONLY (8.0s, 30s, ∞) — zero long skill name clutter!
      const durF = Math.max(0, endFrame - startEv.frame);
      const durSec = durF / FPS;
      const durTxt = isPerm ? '∞' : (durSec >= 10 ? `${Math.round(durSec)}秒` : `${durSec.toFixed(1)}秒`);
      if (bw > 44) {
        ctx.font = `700 10.5px ${MONO}`;
        ctx.fillStyle = isPerm ? '#e0e7ff' : '#d1fae5';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(durTxt, x0 + 27, ly + this.laneH / 2 + 0.5);
      }

      if (act && act.autoPause) this._drawAutoPausePin(ctx, x0, ly + 2);

      const detailName = String(startEv.detail || '').replace(/\s*\([^)]*\).*$/, '').trim();
      const fullSkillName = (detailName && detailName !== 'skill')
        ? detailName
        : ((op.skill && op.skill.name) || (op.stats && op.stats.skillName) || `${skillIndex}技`);
      const cueSuffix = (act && act.cue) ? ` · 参照: ${act.cue}` : '';

      this.hitboxes.push({
        kind: 'action', actionId: startEv.actionId, unitId, frame: startEv.frame,
        x0, x1, y0: barY - 2, y1: barY + barH + 2,
        label: `${op.nameZh || unitId} ${skillIndex}技「${fullSkillName}」 ${startEv.frame}→${endFrame}帧 (${isPerm ? '永续' : `${durSec.toFixed(1)}秒`})${cueSuffix}`,
      });
    }

    _drawAutoPausePin(ctx, x, y) {
      ctx.fillStyle = C.crimson;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + 4, y + 4);
      ctx.lineTo(x, y + 8);
      ctx.lineTo(x - 4, y + 4);
      ctx.closePath();
      ctx.fill();
    }

    _drawDiagnosticBadges(ctx, gx, lanesY, w) {
      const conflicts = (this.simResult && this.simResult.immuneConflicts) || [];
      let badgeY = lanesY + 5;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (const c of conflicts.slice(0, 3)) {
        const x = Math.max(gx + 8, Math.min(gx + w - 180, this._xOf(c.frame)));
        const txt = `免疫冲突: ${c.immunity}`;
        ctx.font = `600 10px ${FONT}`;
        const tw = ctx.measureText(txt).width + 12;
        ctx.fillStyle = 'rgba(244, 63, 94, 0.92)';
        roundRect(ctx, x, badgeY, tw, 17, 4);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.fillText(txt, x + 6, badgeY + 8.5);
        badgeY += 20;
      }

      if (this.aggroInversions && this.aggroInversions.length) {
        const inv = this.aggroInversions[0];
        const f = (inv.candidateFrames && inv.candidateFrames[0]) || 0;
        const x = Math.max(gx + 8, Math.min(gx + w - 200, this._xOf(f)));
        const txt = `仇恨翻转: ${inv.before} ↔ ${inv.after}`;
        ctx.font = `600 10px ${FONT}`;
        const tw = ctx.measureText(txt).width + 12;
        ctx.fillStyle = 'rgba(245, 158, 11, 0.94)';
        roundRect(ctx, x, badgeY, tw, 17, 4);
        ctx.fill();
        ctx.fillStyle = '#1b1204';
        ctx.fillText(txt, x + 6, badgeY + 8.5);
      }
    }

    _drawGutter(ctx, gw, dpY, waveY, lanesY, lanesH) {
      ctx.fillStyle = C.gutter;
      ctx.fillRect(0, 0, gw, this.H);
      ctx.strokeStyle = C.line;
      ctx.beginPath();
      ctx.moveTo(gw + 0.5, 0);
      ctx.lineTo(gw + 0.5, this.H);
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = `700 9.5px ${MONO}`;
      ctx.fillStyle = C.ink3;
      ctx.fillText('30帧/秒', 10, this.rulerH / 2 + 0.5);

      // Compact DP Gutter: min-DP neatly inside left gutter (ZERO curve overlap!)
      ctx.strokeStyle = C.line;
      ctx.beginPath(); ctx.moveTo(0, dpY + 0.5); ctx.lineTo(gw, dpY + 0.5); ctx.stroke();
      ctx.font = `600 10.5px ${FONT}`;
      ctx.fillStyle = C.ink;
      ctx.fillText('费用', 10, dpY + 13);

      const minDp = this.simResult && this.simResult.metrics ? this.simResult.metrics.minDpMargin : null;
      ctx.font = `600 10px ${MONO}`;
      if (minDp != null) {
        ctx.fillStyle = minDp < 0 ? C.crimson : (minDp <= 1 ? C.amber : '#6ee7b7');
        ctx.fillText(`最低 ${minDp >= 0 ? '+' : ''}${minDp}`, 10, dpY + 28);
      } else {
        ctx.fillStyle = C.ink3;
        ctx.fillText('毫费精度', 10, dpY + 28);
      }

      // Enemy Wave Gutter
      ctx.strokeStyle = C.line;
      ctx.beginPath(); ctx.moveTo(0, waveY + 0.5); ctx.lineTo(gw, waveY + 0.5); ctx.stroke();
      ctx.font = `600 10.5px ${FONT}`;
      ctx.fillStyle = C.ink2;
      ctx.fillText('敌方波次', 10, waveY + this.waveH / 2 + 0.5);

      // Operator Lane Headers (Compact 28x28 portrait + crisp short name — ZERO dense sub-lines!)
      ctx.strokeStyle = C.line;
      ctx.beginPath(); ctx.moveTo(0, lanesY + 0.5); ctx.lineTo(gw, lanesY + 0.5); ctx.stroke();

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, lanesY, gw, lanesH);
      ctx.clip();

      const ops = this._operators();
      ops.forEach((op, idx) => {
        const unitId = op.unitId || op.charId || `U${idx + 1}`;
        const charId = op.charId || op.presetId || unitId;
        const prof = String(op.profession || (op.stats && op.stats.profession) || '').toUpperCase();
        const rarity = Number(op.rarity || (op.stats && op.stats.rarity) || 6);
        const ly = lanesY + idx * this.laneH - this.scrollY;
        if (ly + this.laneH < lanesY || ly > lanesY + lanesH) return;

        if (this.selectedUnitId === unitId) {
          ctx.fillStyle = 'rgba(56, 189, 248, 0.12)';
          ctx.fillRect(0, ly, gw, this.laneH);
          ctx.fillStyle = C.cyan;
          ctx.fillRect(0, ly + 3, 2.5, this.laneH - 6);
        }

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
        ctx.beginPath();
        ctx.moveTo(0, ly + this.laneH + 0.5);
        ctx.lineTo(gw, ly + this.laneH + 0.5);
        ctx.stroke();

        // Crisp 28x28 operator portrait
        window.MujicaIcons.drawAvatar(ctx, {
          charId,
          nameZh: op.nameZh || unitId,
          profession: prof,
          rarity,
          x: 8,
          y: ly + 5,
          size: 28,
          radius: 6,
          showRarityStripe: true,
          borderColor: this.selectedUnitId === unitId ? 'rgba(56, 189, 248, 0.7)' : 'rgba(255,255,255,0.09)',
        });

        const name = op.nameZh || (op.stats && op.stats.nameZh) || unitId;
        const textX = 42;
        const maxTextW = gw - textX - 6;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.font = `600 11.5px ${FONT}`;
        ctx.fillStyle = this.selectedUnitId === unitId ? '#fff' : C.ink;
        ctx.fillText(clipText(ctx, name, maxTextW), textX, ly + this.laneH / 2 + 0.5);

        this.hitboxes.push({
          kind: 'gutter-lane', unitId, x0: 0, x1: gw, y0: ly, y1: ly + this.laneH,
        });
      });

      ctx.restore();
    }

    _drawHoverTooltip(ctx, W, H) {
      const h = this.hover;
      const dp = this._dpAtFrame(h.frame);
      const line1 = `${fmtClock(h.frame)} · ${h.frame}帧${dp != null ? ` · ${dp}费` : ''}`;
      const line2 = h.item && h.item.label ? h.item.label : null;

      ctx.font = `600 10px ${MONO}`;
      let tw = ctx.measureText(line1).width;
      if (line2) {
        ctx.font = `500 11px ${FONT}`;
        tw = Math.max(tw, ctx.measureText(line2).width);
      }
      const boxW = Math.min(380, tw + 18);
      const boxH = line2 ? 38 : 22;
      let bx = h.x + 14;
      let by = Math.max(this.rulerH + 4, h.y - boxH - 8);
      if (bx + boxW > W - 8) bx = h.x - boxW - 14;
      if (by + boxH > H - 8) by = H - boxH - 8;

      ctx.fillStyle = 'rgba(15, 20, 29, 0.96)';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.5)';
      roundRect(ctx, bx, by, boxW, boxH, 6);
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = `600 10px ${MONO}`;
      ctx.fillStyle = C.cyanBright;
      ctx.fillText(line1, bx + 9, by + 11);
      if (line2) {
        ctx.font = `500 11px ${FONT}`;
        ctx.fillStyle = C.ink;
        ctx.fillText(clipText(ctx, line2, boxW - 18), bx + 9, by + 27);
      }
    }
  }

  window.MujicaTimelineCanvas = MujicaTimelineCanvas;
}());
