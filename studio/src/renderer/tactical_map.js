/* Mujica CC Studio — v3 High-Contrast 3D-Feeling Arknights Tactical Map Canvas
 * Renders:
 *  - Elevated 3D High Ground (#425674 top, #6b88b4 bevel, 5px #223047 front lip + drop shadow)
 *  - Recessed Melee Ground (#1f2735 floor, #151b26 inner bevel, #334157 crisp grid)
 *  - Obsidian Unbuildable Walls/Void (#0b0f17 + diagonal hatch)
 *  - Glowing Red Spawn Gates & Blue Defense Gates & Violet Teleport Tiles
 *  - Dynamic global_forbid_location hazard stripes + bold crimson X
 *  - Live Playhead-Driven Deployed Operator Portraits (up to 48x48) + Active Skill Aura
 *    + Overlapped 22x22 REAL SKILL ICON + Bright Cyan Directional Chevron + range_id Overlay
 *  - Live Playhead-Driven Walking Enemy Portraits (32x32 crimson circles + mini HP bar + status dot)
 *  - Drag-and-Drop Legal Tile Emerald Highlights + Red Shake Feedback on Forbidden/Invalid Drops
 */
(function () {
  'use strict';

  const FONT = '"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif';
  const MONO = '"Cascadia Mono","Consolas","Microsoft YaHei UI",monospace';

  const ROUTE_PALETTE = ['#38bdf8', '#f59e0b', '#a78bfa', '#34d399', '#fb7185', '#eab308'];

  function rotateOffset(col, row, dir) {
    switch (String(dir || 'RIGHT').toUpperCase()) {
      case 'UP': return { col: -row, row: col };
      case 'DOWN': return { col: row, row: -col };
      case 'LEFT': return { col: -col, row: -row };
      case 'RIGHT':
      default: return { col, row };
    }
  }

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

  function normalizeMap(mapData) {
    if (!mapData || typeof mapData !== 'object') return null;
    const grid = Array.isArray(mapData.grid) ? mapData.grid : (Array.isArray(mapData.map) ? mapData.map : null);
    const palette = Array.isArray(mapData.palette) ? mapData.palette : (Array.isArray(mapData.tiles) ? mapData.tiles : []);
    if (!grid || !grid.length) return null;
    const height = Number(mapData.height) || grid.length;
    const width = Number(mapData.width) || grid.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    if (width <= 0 || height <= 0) return null;
    return { width, height, grid, palette };
  }

  function tileAt(norm, col, row) {
    const gy = norm.height - 1 - row;
    if (gy < 0 || gy >= norm.grid.length) return null;
    const gRow = norm.grid[gy];
    if (!gRow || col < 0 || col >= gRow.length) return null;
    const idx = gRow[col];
    return norm.palette[idx] || { tileKey: 'tile_forbidden', buildableType: 'NONE', heightType: 'HIGHLAND' };
  }

  function normalizeRoutes(routes) {
    if (!routes) return [];
    if (Array.isArray(routes)) return routes;
    if (Array.isArray(routes.routes)) return routes.routes;
    return [];
  }

  function extractRoutePoints(rt) {
    if (!rt || rt.empty) return [];
    const sp = rt.startPosition || rt.start;
    const ep = rt.endPosition || rt.end;
    if (!sp) return [];
    const pts = [];
    const pushPt = (p, meta) => {
      if (!p) return;
      const c = p.col != null ? Number(p.col) : Number(p[0]);
      const r = p.row != null ? Number(p.row) : Number(p[1]);
      if (Number.isFinite(c) && Number.isFinite(r)) pts.push({ c, r, meta });
    };
    pushPt(sp, { type: 'START' });
    for (const cp of (rt.checkpoints || [])) {
      const t = String(cp.type || 'MOVE');
      const isMovePt = t === 'MOVE' || t === 'PATROL_MOVE' || t === 'APPEAR_AT_POS' || cp.type === 0;
      if (isMovePt && cp.position) {
        pushPt(cp.position, { type: t, time: cp.time });
      } else if (pts.length) {
        pts[pts.length - 1].wait = { type: t, time: cp.time };
      }
    }
    if (ep) pushPt(ep, { type: 'END' });
    return pts;
  }

  class MujicaTacticalMap {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.opts = opts || {};

      this.map = null;
      this.routes = [];
      this.routeWeights = new Map();
      this.routeMode = 'clean';
      this.routeFilter = 0;
      this.hoverRouteIndex = null;
      this.forbiddenSet = new Set();
      this.selectedTile = null;
      this.hoverTile = null;
      this.direction = 'RIGHT';
      this.rangeGrids = [];
      this.selectedOpId = null;
      this.selectedOpLabel = '';
      this.squadMarkers = [];
      this.liveEnemies = [];

      // Paired tunnel channels (`A`, `B`, `C`...) + connector lines + tactical freehand line drawing
      this.channelPairs = []; // [{ letter, color, inTile:[c,r], outTile:[c,r] }]
      this.channelTileMap = new Map(); // "c,r" -> { letter, color, kind:'in'|'out', pair }
      this.showChannels = true;
      this.hoverChannelLetter = null;

      this.drawMode = false;
      this.userLines = []; // [{ c0, r0, c1, r1, color }] stored in map tile coords!
      this._drawingLine = null;

      // Enemy attack range visualization (hover, click-pin, preview-all, right-panel enemy preview)
      this.showAllEnemyRanges = false;
      this.hoverEnemy = null;
      this.pinnedEnemyId = null;
      this.previewEnemySpec = null; // { enemyId, name, rangeRadius, baseRangeRadius, rangeMul, applyWay, level, col?, row? }
      this._enemyHitboxes = []; // [{ enemy, cx, cy, r }]

      // Drag-and-drop visual overlay & invalid-drop shake state
      this.dragState = null; // { position: 'MELEE'|'RANGED'|'ALL', hoverTile: {col,row}|null, unitId }
      this.shakeState = null; // { col, row, startTs, duration }
      this._shakeRaf = null;

      this.W = 760;
      this.H = 440;
      this.DPR = 1;
      this.layout = { ox: 0, oy: 0, cell: 48 };

      this._onIconLoad = () => this.draw();
      const icons = window.MujicaIcons || window.MujicaAvatars;
      if (icons) icons.subscribe(this._onIconLoad);

      this._bindEvents();
      this._observeResize();
    }

    setData(payload) {
      if (!payload) return;
      const icons = window.MujicaIcons || window.MujicaAvatars;
      if (payload.mapData !== undefined) this.map = normalizeMap(payload.mapData);
      if (payload.routes !== undefined) this.routes = normalizeRoutes(payload.routes);
      if (payload.mapData !== undefined || payload.routes !== undefined) {
        this._rebuildChannelPairs();
      }
      if (payload.showChannels !== undefined) this.showChannels = Boolean(payload.showChannels);
      if (payload.showAllEnemyRanges !== undefined) this.showAllEnemyRanges = Boolean(payload.showAllEnemyRanges);
      if (payload.previewEnemySpec !== undefined) this.previewEnemySpec = payload.previewEnemySpec;
      if (payload.routeWeights !== undefined) this.routeWeights = payload.routeWeights || new Map();
      if (payload.routeMode !== undefined) this.routeMode = payload.routeMode || 'clean';
      if (payload.routeFilter !== undefined) this.routeFilter = payload.routeFilter;
      if (payload.hoverRouteIndex !== undefined) this.hoverRouteIndex = payload.hoverRouteIndex;
      if (payload.forbiddenTiles !== undefined) {
        this.forbiddenSet = new Set();
        for (const t of (payload.forbiddenTiles || [])) {
          if (Array.isArray(t) && t.length >= 2) this.forbiddenSet.add(`${t[0]},${t[1]}`);
          else if (t && t.col != null && t.row != null) this.forbiddenSet.add(`${t.col},${t.row}`);
        }
      }
      if (payload.selectedTile !== undefined) this.selectedTile = payload.selectedTile;
      if (payload.direction !== undefined) this.direction = payload.direction;
      if (payload.rangeGrids !== undefined) this.rangeGrids = payload.rangeGrids || [];
      if (payload.selectedOpId !== undefined) this.selectedOpId = payload.selectedOpId || null;
      if (payload.selectedOpLabel !== undefined) this.selectedOpLabel = payload.selectedOpLabel || '';
      if (payload.squadMarkers !== undefined) {
        this.squadMarkers = payload.squadMarkers || [];
        if (icons) {
          icons.preloadAvatars(this.squadMarkers.map((m) => m.charId || m.unitId));
          if (icons.preloadSkills) icons.preloadSkills(this.squadMarkers.map((m) => m.skillId).filter(Boolean));
        }
      }
      if (payload.liveEnemies !== undefined) {
        this.liveEnemies = payload.liveEnemies || [];
        if (icons && icons.preloadEnemies) {
          icons.preloadEnemies(this.liveEnemies.map((e) => e.enemyId).filter(Boolean));
        }
      }
      this.draw();
    }

    setLiveSnapshot(squadMarkers, liveEnemies) {
      const icons = window.MujicaIcons || window.MujicaAvatars;
      if (squadMarkers !== undefined) {
        this.squadMarkers = squadMarkers || [];
        if (icons) {
          icons.preloadAvatars(this.squadMarkers.map((m) => m.charId || m.unitId));
          if (icons.preloadSkills) icons.preloadSkills(this.squadMarkers.map((m) => m.skillId).filter(Boolean));
        }
      }
      if (liveEnemies !== undefined) {
        this.liveEnemies = liveEnemies || [];
        if (icons && icons.preloadEnemies) {
          icons.preloadEnemies(this.liveEnemies.map((e) => e.enemyId).filter(Boolean));
        }
      }
      this.draw();
    }

    setHoverRoute(routeIdx) {
      const next = routeIdx == null ? null : Number(routeIdx);
      if (next !== this.hoverRouteIndex) {
        this.hoverRouteIndex = next;
        this.draw();
      }
    }

    setDragState(dragState) {
      this.dragState = dragState || null;
      this.draw();
    }

    triggerInvalidShake(col, row) {
      this.shakeState = { col, row, startTs: performance.now(), duration: 340 };
      const tick = () => {
        if (!this.shakeState) return;
        const elapsed = performance.now() - this.shakeState.startTs;
        if (elapsed >= this.shakeState.duration) {
          this.shakeState = null;
          this.draw();
          return;
        }
        this.draw();
        this._shakeRaf = requestAnimationFrame(tick);
      };
      if (this._shakeRaf) cancelAnimationFrame(this._shakeRaf);
      this._shakeRaf = requestAnimationFrame(tick);
    }

    isTileLegalForPosition(col, row, opPosition) {
      if (!this.map) return { ok: false, reason: '当前无地图数据' };
      if (this.forbiddenSet.has(`${col},${row}`)) return { ok: false, reason: '该格被危机词条禁用 (禁格×)' };
      const tile = tileAt(this.map, col, row);
      if (!tile) return { ok: false, reason: '超出地图边界' };
      const bt = String(tile.buildableType || 'NONE').toUpperCase();
      if (bt === 'NONE') return { ok: false, reason: '该地形不可部署干员' };
      const pos = String(opPosition || 'ALL').toUpperCase();
      if (bt === 'ALL' || pos === 'ALL' || !pos) return { ok: true };
      if (pos === 'MELEE' && bt === 'MELEE') return { ok: true };
      if (pos === 'RANGED' && bt === 'RANGED') return { ok: true };
      return {
        ok: false,
        reason: pos === 'RANGED' ? '高台干员无法部署在地面格' : '地面干员无法部署在高台格',
      };
    }

    pixelToTile(clientX, clientY) {
      const r = this.canvas.getBoundingClientRect();
      return this._pixelToTile(clientX - r.left, clientY - r.top);
    }

    getTileScreenRect(col, row) {
      if (!this.map) return null;
      this._computeLayout();
      const rect = this._tileToRect(col, row);
      return {
        x: rect.x,
        y: rect.y,
        w: rect.w,
        h: rect.h,
        cx: rect.x + rect.w / 2,
        cy: rect.y + rect.h / 2,
      };
    }

    destroy() {
      if (this._ro) this._ro.disconnect();
      if (this._shakeRaf) cancelAnimationFrame(this._shakeRaf);
      const icons = window.MujicaIcons || window.MujicaAvatars;
      if (icons) icons.unsubscribe(this._onIconLoad);
    }

    _observeResize() {
      const resize = () => {
        const rect = this.canvas.parentElement ? this.canvas.parentElement.getBoundingClientRect() : this.canvas.getBoundingClientRect();
        this.DPR = window.devicePixelRatio || 1;
        this.W = Math.max(200, Math.floor(rect.width));
        this.H = Math.max(160, Math.floor(rect.height));
        this.canvas.width = Math.round(this.W * this.DPR);
        this.canvas.height = Math.round(this.H * this.DPR);
        this.draw();
      };
      resize();
      if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
        this._ro = new ResizeObserver(resize);
        this._ro.observe(this.canvas.parentElement);
      }
      window.addEventListener('resize', resize);
    }

    _computeLayout() {
      if (!this.map) return;
      const padX = 24;
      const padTop = 44;
      const padBot = 40;
      const cell = Math.max(
        24,
        Math.min(72, Math.floor(Math.min((this.W - padX * 2) / this.map.width, (this.H - padTop - padBot) / this.map.height)))
      );
      const gridW = cell * this.map.width;
      const gridH = cell * this.map.height;
      this.layout = {
        ox: Math.floor((this.W - gridW) / 2),
        oy: Math.floor(padTop + (this.H - padTop - padBot - gridH) / 2),
        cell,
      };
    }

    _tileToRect(col, row) {
      const { ox, oy, cell } = this.layout;
      const gy = this.map.height - 1 - row;
      return { x: ox + col * cell, y: oy + gy * cell, w: cell, h: cell };
    }

    _tileCenter(col, row) {
      const r = this._tileToRect(col, row);
      return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    }

    _coordToPixel(col, row) {
      const { ox, oy, cell } = this.layout;
      return {
        x: ox + (col + 0.5) * cell,
        y: oy + (this.map.height - 0.5 - row) * cell,
      };
    }

    _pixelToTile(px, py) {
      if (!this.map) return null;
      const { ox, oy, cell } = this.layout;
      const col = Math.floor((px - ox) / cell);
      const gy = Math.floor((py - oy) / cell);
      if (col < 0 || col >= this.map.width || gy < 0 || gy >= this.map.height) return null;
      return { col, row: this.map.height - 1 - gy };
    }

    setShowChannels(on) {
      this.showChannels = Boolean(on);
      this.draw();
    }

    setShowAllEnemyRanges(on) {
      this.showAllEnemyRanges = Boolean(on);
      this.draw();
    }

    setPreviewEnemyRange(spec) {
      this.previewEnemySpec = spec || null;
      this.draw();
    }

    setPinnedEnemy(enemyId) {
      this.pinnedEnemyId = enemyId || null;
      this.draw();
    }

    setDrawMode(on) {
      this.drawMode = Boolean(on);
      this._drawingLine = null;
      this.canvas.style.cursor = this.drawMode ? 'crosshair' : 'default';
      this.draw();
    }

    clearUserLines() {
      this.userLines = [];
      this._drawingLine = null;
      if (this.opts.onLinesChange) this.opts.onLinesChange(0);
      this.draw();
    }

    _rebuildChannelPairs() {
      this.channelPairs = [];
      this.channelTileMap = new Map();
      if (!this.map) return;

      const CHANNEL_COLORS = ['#c084fc', '#fbbf24', '#34d399', '#fb7185', '#38bdf8', '#f97316'];
      const telIns = [];
      const telOuts = [];
      for (let r = 0; r < this.map.height; r++) {
        for (let c = 0; c < this.map.width; c++) {
          const t = tileAt(this.map, c, r);
          const k = String((t && t.tileKey) || '');
          if (k === 'tile_telin') telIns.push([c, r]);
          else if (k === 'tile_telout') telOuts.push([c, r]);
        }
      }
      const telInSet = new Set(telIns.map(([c, r]) => `${c},${r}`));
      const telOutSet = new Set(telOuts.map(([c, r]) => `${c},${r}`));

      // 1) Extract exact pairs from route checkpoints: MOVE(inPos) -> DISAPPEAR -> ... -> APPEAR_AT_POS(outPos)
      const seenPairs = new Set();
      const rawPairs = [];
      for (const rt of (this.routes || [])) {
        if (!rt || !Array.isArray(rt.checkpoints) || !rt.checkpoints.length) continue;
        let lastPos = rt.startPosition || rt.start || null;
        let disappearedFrom = null;
        for (const cp of rt.checkpoints) {
          const t = String(cp.type || 'MOVE');
          const pos = cp.position;
          if ((t === 'MOVE' || t === 'PATROL_MOVE' || cp.type === 0) && pos && Number.isFinite(Number(pos.col)) && Number.isFinite(Number(pos.row))) {
            lastPos = { col: Number(pos.col), row: Number(pos.row) };
          } else if (t === 'DISAPPEAR' || cp.type === 5) {
            if (lastPos) disappearedFrom = lastPos;
          } else if ((t === 'APPEAR_AT_POS' || cp.type === 6) && pos && Number.isFinite(Number(pos.col)) && Number.isFinite(Number(pos.row))) {
            const outPos = { col: Number(pos.col), row: Number(pos.row) };
            if (disappearedFrom) {
              const pk = `${disappearedFrom.col},${disappearedFrom.row}->${outPos.col},${outPos.row}`;
              if (!seenPairs.has(pk)) {
                seenPairs.add(pk);
                rawPairs.push({ inTile: [disappearedFrom.col, disappearedFrom.row], outTile: [outPos.col, outPos.row] });
              }
              disappearedFrom = null;
            }
            lastPos = outPos;
          }
        }
      }

      // Sort deterministically (top-to-bottom by exit row descending, then col) so A is top channel, B is bottom channel!
      rawPairs.sort((a, b) => (b.outTile[1] - a.outTile[1]) || (a.outTile[0] - b.outTile[0]) || (b.inTile[1] - a.inTile[1]));

      const usedIn = new Set();
      const usedOut = new Set();
      const addPair = (inTile, outTile) => {
        const idx = this.channelPairs.length;
        const letter = String.fromCharCode(65 + (idx % 26));
        const color = CHANNEL_COLORS[idx % CHANNEL_COLORS.length];
        const pair = { letter, color, inTile, outTile };
        this.channelPairs.push(pair);
        const ik = `${inTile[0]},${inTile[1]}`;
        const ok = `${outTile[0]},${outTile[1]}`;
        usedIn.add(ik);
        usedOut.add(ok);
        this.channelTileMap.set(ik, { letter, color, kind: 'in', pair });
        this.channelTileMap.set(ok, { letter, color, kind: 'out', pair });
      };

      for (const p of rawPairs) {
        const ik = `${p.inTile[0]},${p.inTile[1]}`;
        const ok = `${p.outTile[0]},${p.outTile[1]}`;
        if ((telInSet.size === 0 || telInSet.has(ik)) && (telOutSet.size === 0 || telOutSet.has(ok))) {
          addPair(p.inTile, p.outTile);
        }
      }

      // Fallback: pair any remaining unmatched telin/telout tiles
      const remIn = telIns.filter(([c, r]) => !usedIn.has(`${c},${r}`));
      const remOut = telOuts.filter(([c, r]) => !usedOut.has(`${c},${r}`));
      const nRem = Math.max(remIn.length, remOut.length);
      for (let i = 0; i < nRem; i++) {
        const inT = remIn[i];
        const outT = remOut[i];
        if (inT && outT) addPair(inT, outT);
        else if (inT) {
          const idx = this.channelPairs.length;
          const letter = String.fromCharCode(65 + (idx % 26));
          const color = CHANNEL_COLORS[idx % CHANNEL_COLORS.length];
          this.channelTileMap.set(`${inT[0]},${inT[1]}`, { letter, color, kind: 'in', pair: null });
        } else if (outT) {
          const idx = this.channelPairs.length;
          const letter = String.fromCharCode(65 + (idx % 26));
          const color = CHANNEL_COLORS[idx % CHANNEL_COLORS.length];
          this.channelTileMap.set(`${outT[0]},${outT[1]}`, { letter, color, kind: 'out', pair: null });
        }
      }
    }

    _pixelToCoordFloat(px, py) {
      if (!this.map) return null;
      const { ox, oy, cell } = this.layout;
      return {
        col: (px - ox) / cell - 0.5,
        row: this.map.height - 0.5 - (py - oy) / cell,
      };
    }

    _hitTestEnemy(px, py) {
      for (let i = this._enemyHitboxes.length - 1; i >= 0; i--) {
        const hb = this._enemyHitboxes[i];
        if (Math.hypot(px - hb.cx, py - hb.cy) <= hb.r + 4) return hb.enemy;
      }
      return null;
    }

    _bindEvents() {
      const el = this.canvas;
      el.addEventListener('contextmenu', (e) => {
        if (this.drawMode || this.userLines.length) {
          e.preventDefault();
          if (this.userLines.length) {
            this.userLines.pop();
            if (this.opts.onLinesChange) this.opts.onLinesChange(this.userLines.length);
            this.draw();
          }
        }
      });

      el.addEventListener('pointermove', (e) => {
        const r = el.getBoundingClientRect();
        const px = e.clientX - r.left;
        const py = e.clientY - r.top;

        if (this.drawMode) {
          if (this._drawingLine) {
            const pt = this._pixelToCoordFloat(px, py);
            if (pt) {
              this._drawingLine.c1 = pt.col;
              this._drawingLine.r1 = pt.row;
              this.draw();
            }
          }
          el.style.cursor = 'crosshair';
          return;
        }

        const hitE = this._hitTestEnemy(px, py);
        const enemyChanged = (hitE && !this.hoverEnemy) || (!hitE && this.hoverEnemy) || (hitE && this.hoverEnemy && hitE.id !== this.hoverEnemy.id);
        this.hoverEnemy = hitE;

        const t = this._pixelToTile(px, py);
        const ch = t ? this.channelTileMap.get(`${t.col},${t.row}`) : null;
        const chLetter = ch ? ch.letter : null;
        const chChanged = chLetter !== this.hoverChannelLetter;
        this.hoverChannelLetter = chLetter;

        const changed = (!t && this.hoverTile) || (t && (!this.hoverTile || t.col !== this.hoverTile.col || t.row !== this.hoverTile.row));
        if (changed || enemyChanged || chChanged || this.previewEnemySpec) {
          this.hoverTile = t;
          el.style.cursor = (hitE || t) ? 'pointer' : 'default';
          this.draw();
        }
      });

      el.addEventListener('pointerleave', () => {
        this._drawingLine = null;
        let dirty = false;
        if (this.hoverTile) { this.hoverTile = null; dirty = true; }
        if (this.hoverEnemy) { this.hoverEnemy = null; dirty = true; }
        if (this.hoverChannelLetter) { this.hoverChannelLetter = null; dirty = true; }
        if (dirty) this.draw();
      });

      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const r = el.getBoundingClientRect();
        const px = e.clientX - r.left;
        const py = e.clientY - r.top;

        if (this.drawMode) {
          const pt = this._pixelToCoordFloat(px, py);
          if (pt) {
            this._drawingLine = { c0: pt.col, r0: pt.row, c1: pt.col, r1: pt.row, color: '#fbbf24' };
            if (el.setPointerCapture) { try { el.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ } }
            this.draw();
          }
          return;
        }

        // Click on a walking enemy portrait -> pin/unpin its live attack range circle!
        const hitE = this._hitTestEnemy(px, py);
        if (hitE) {
          this.pinnedEnemyId = (this.pinnedEnemyId === hitE.id) ? null : hitE.id;
          this.draw();
          if (this.opts.onPinEnemy) this.opts.onPinEnemy(this.pinnedEnemyId ? hitE : null);
          return;
        }

        const t = this._pixelToTile(px, py);
        if (!t) {
          this.pinnedEnemyId = null;
          if (this.opts.onClickEmpty) this.opts.onClickEmpty();
          this.draw();
          return;
        }
        this.selectedTile = t;
        this.draw();
        if (this.opts.onSelectTile) {
          const info = tileAt(this.map, t.col, t.row);
          const marker = this.squadMarkers.find((m) => Array.isArray(m.tile) && Number(m.tile[0]) === t.col && Number(m.tile[1]) === t.row);
          const screenRect = this.getTileScreenRect(t.col, t.row);
          this.opts.onSelectTile(t.col, t.row, info, this.forbiddenSet.has(`${t.col},${t.row}`), marker || null, screenRect);
        }
      });

      el.addEventListener('pointerup', () => {
        if (this.drawMode && this._drawingLine) {
          const ln = this._drawingLine;
          this._drawingLine = null;
          const dist = Math.hypot(ln.c1 - ln.c0, ln.r1 - ln.r0);
          if (dist >= 0.25) {
            this.userLines.push(ln);
            if (this.opts.onLinesChange) this.opts.onLinesChange(this.userLines.length);
          }
          this.draw();
        }
      });
    }

    draw() {
      const ctx = this.ctx;
      const W = this.W;
      const H = this.H;
      ctx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
      ctx.clearRect(0, 0, W, H);

      // Calm radial obsidian backdrop so the tactical board pops with depth
      const bgGrad = ctx.createRadialGradient(W * 0.5, H * 0.45, 40, W * 0.5, H * 0.5, Math.max(W, H) * 0.72);
      bgGrad.addColorStop(0, '#101622');
      bgGrad.addColorStop(1, '#080b11');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, W, H);

      if (!this.map) {
        ctx.font = `13px ${FONT}`;
        ctx.fillStyle = '#5e6d82';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('当前关卡暂无 2D 地图网格数据（可切换危机关卡或拖入 level_*.json）', W / 2, H / 2);
        ctx.textAlign = 'left';
        return;
      }

      this._computeLayout();
      const { ox, oy, cell } = this.layout;
      const gridW = cell * this.map.width;
      const gridH = cell * this.map.height;

      // Subtle dark board plinth frame behind grid
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
      ctx.shadowBlur = 22;
      roundRect(ctx, ox - 4, oy - 4, gridW + 8, gridH + 8, 8);
      ctx.fillStyle = '#070a0f';
      ctx.fill();
      ctx.restore();
      roundRect(ctx, ox - 4, oy - 4, gridW + 8, gridH + 8, 8);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // 1) Coordinate Axis Labels
      ctx.font = `600 9.5px ${MONO}`;
      ctx.fillStyle = '#4e6078';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let c = 0; c < this.map.width; c++) {
        ctx.fillText(String(c), ox + c * cell + cell / 2, oy - 11);
      }
      for (let r = 0; r < this.map.height; r++) {
        const gy = this.map.height - 1 - r;
        ctx.fillText(String(r), ox - 12, oy + gy * cell + cell / 2);
      }

      // 2) Pass A: Recessed Low Ground, Walls, Void, Gates (top-to-bottom gy=0..H-1)
      const highGroundQueue = [];
      for (let gy = 0; gy < this.map.height; gy++) {
        const r = this.map.height - 1 - gy;
        for (let c = 0; c < this.map.width; c++) {
          const tile = tileAt(this.map, c, r);
          const rect = this._tileToRect(c, r);
          const bt = String((tile && tile.buildableType) || 'NONE').toUpperCase();
          if (bt === 'RANGED' || bt === 'ALL') {
            highGroundQueue.push({ tile, rect, c, r });
          } else {
            this._drawTile(ctx, tile, rect, c, r, false);
          }
        }
      }

      // 3) Pass B: Elevated High Ground (drawn OVER adjacent low tiles so 3D drop shadows pop!)
      for (const item of highGroundQueue) {
        this._drawTile(ctx, item.tile, item.rect, item.c, item.r, true);
      }

      // 4) Drag-and-drop legal tile highlight layer
      if (this.dragState) {
        this._drawDragHighlights(ctx);
      }

      // 5) Clean Non-Spaghetti Routes
      if (this.routeMode !== 'off' && this.routes.length) {
        this._drawRoutes(ctx);
      }

      // 5b) Paired Tunnel Channel Connector Lines (`A ──▶ A`, `B ──▶ B`)
      if (this.showChannels && this.channelPairs.length) {
        this._drawChannelLines(ctx);
      }

      // 6) Real range_id Attack Range Overlay for selected operator
      if (this.selectedTile && this.rangeGrids && this.rangeGrids.length) {
        this._drawRangeOverlay(ctx);
      }

      // 6b) Enemy Attack Range Rings (hovered / pinned / all / right-panel preview)
      const threatenedTiles = this._drawEnemyAttackRanges(ctx);

      // 7) Live Playhead-Driven Deployed Operator Portraits + Active Skill Aura + Skill Icons
      this._drawSquadPortraits(ctx, threatenedTiles);

      // 8) Live Playhead-Driven Walking Enemy Portraits (32x32 crimson circles + mini HP bar)
      this._enemyHitboxes = [];
      if (this.liveEnemies && this.liveEnemies.length) {
        this._drawLiveEnemies(ctx);
      }

      // 8b) User Freehand Tactical Lines / Arrows
      if (this.userLines.length || this._drawingLine) {
        this._drawUserLines(ctx);
      }

      // 9) Hover Tooltip for Enemy or Operator
      if (!this.dragState && !this.drawMode) {
        if (this.hoverEnemy) {
          this._drawEnemyHoverTag(ctx, this.hoverEnemy);
        } else if (this.hoverTile) {
          const hm = this.squadMarkers.find(
            (m) => Array.isArray(m.tile) && Number(m.tile[0]) === this.hoverTile.col && Number(m.tile[1]) === this.hoverTile.row
          );
          if (hm) this._drawOperatorHoverTag(ctx, hm);
        }
      }
      ctx.textAlign = 'left';
    }

    _shakeOffsetFor(col, row) {
      if (!this.shakeState || this.shakeState.col !== col || this.shakeState.row !== row) return 0;
      const p = (performance.now() - this.shakeState.startTs) / this.shakeState.duration;
      return Math.sin(p * Math.PI * 6) * 5 * (1 - p);
    }

    _drawTile(ctx, tile, rect, col, row, isElevated) {
      const sx = this._shakeOffsetFor(col, row);
      const x = rect.x + sx;
      const y = rect.y;
      const w = rect.w;
      const h = rect.h;
      const key = String((tile && tile.tileKey) || '');
      const buildable = String((tile && tile.buildableType) || 'NONE').toUpperCase();
      const isForbid = this.forbiddenSet.has(`${col},${row}`);
      const isSelected = this.selectedTile && this.selectedTile.col === col && this.selectedTile.row === row;
      const isHover = this.hoverTile && this.hoverTile.col === col && this.hoverTile.row === row;
      const isShaking = sx !== 0;

      if (isElevated) {
        // ===== HIGH GROUND (RANGED / ALL): Bright Raised Architectural Concrete Platform =====
        const lipH = Math.max(5, Math.min(8, Math.round(h * 0.14)));
        const pad = 1.5;

        // Strong downward cast shadow onto lower melee tiles
        ctx.save();
        ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
        ctx.shadowBlur = 9;
        ctx.shadowOffsetY = 5;
        roundRect(ctx, x + pad, y + pad - 2, w - pad * 2, h - pad * 2 + 2, 4);
        ctx.fillStyle = '#263448';
        ctx.fill();
        ctx.restore();

        // Thick 3D vertical front cliff face (#263448)
        roundRect(ctx, x + pad, y + pad - 2, w - pad * 2, h - pad * 2 + 2, 4);
        ctx.fillStyle = '#263448';
        ctx.fill();

        // Bright light silver-stone raised slab (~3x luminance vs dark melee floor!)
        const topH = h - pad * 2 - lipH + 2;
        const grad = ctx.createLinearGradient(x, y - 2, x, y + topH);
        grad.addColorStop(0, '#697e9c');
        grad.addColorStop(1, '#526682');
        roundRect(ctx, x + pad, y + pad - 2, w - pad * 2, topH, 3.5);
        ctx.fillStyle = grad;
        ctx.fill();

        // Crisp bright top-edge catchlight rim
        ctx.fillStyle = '#a8c2e0';
        ctx.fillRect(x + pad + 2, y + pad - 1.5, w - pad * 2 - 4, 2);

        // Architectural inset bevel & 4 corner rivets so high ground is unmistakable even in grayscale
        roundRect(ctx, x + pad, y + pad - 2, w - pad * 2, topH, 3.5);
        ctx.strokeStyle = 'rgba(186, 210, 238, 0.45)';
        ctx.lineWidth = 1;
        ctx.stroke();

        if (w >= 34) {
          roundRect(ctx, x + pad + 5, y + pad + 2.5, w - pad * 2 - 10, Math.max(8, topH - 9), 2);
          ctx.strokeStyle = 'rgba(226, 239, 255, 0.14)';
          ctx.stroke();
          ctx.fillStyle = 'rgba(226, 239, 255, 0.30)';
          const rIns = 4.5;
          ctx.fillRect(x + pad + rIns, y + pad + 2, 2, 2);
          ctx.fillRect(x + w - pad - rIns - 2, y + pad + 2, 2, 2);
          ctx.fillRect(x + pad + rIns, y + pad + topH - 6.5, 2, 2);
          ctx.fillRect(x + w - pad - rIns - 2, y + pad + topH - 6.5, 2, 2);
        }
      } else if (key === 'tile_start' || key === 'tile_flystart') {
        // ===== RED SPAWN PORTAL (Iconic Visual Only — ZERO Text) =====
        ctx.save();
        ctx.shadowColor = 'rgba(244, 63, 94, 0.48)';
        ctx.shadowBlur = 11;
        roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 5);
        ctx.fillStyle = 'rgba(225, 29, 72, 0.34)';
        ctx.fill();
        ctx.restore();

        roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 5);
        ctx.strokeStyle = '#fb7185';
        ctx.lineWidth = 1.8;
        ctx.stroke();

        // Crisp iconic Arknights red spawn diamond & inner core
        const cx = x + w / 2;
        const cy = y + h / 2;
        const dr = Math.min(w, h) * 0.27;
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 228, 230, 0.82)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(cx, cy - dr);
        ctx.lineTo(cx + dr, cy);
        ctx.lineTo(cx, cy + dr);
        ctx.lineTo(cx - dr, cy);
        ctx.closePath();
        ctx.fillStyle = 'rgba(244, 63, 94, 0.45)';
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#ffe4e6';
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(2.4, dr * 0.28), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else if (key === 'tile_end') {
        // ===== BLUE DEFENSE PORTAL (Iconic Visual Only — ZERO Text) =====
        ctx.save();
        ctx.shadowColor = 'rgba(56, 189, 248, 0.48)';
        ctx.shadowBlur = 11;
        roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 5);
        ctx.fillStyle = 'rgba(14, 165, 233, 0.30)';
        ctx.fill();
        ctx.restore();

        roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 5);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.8;
        ctx.stroke();

        // Crisp geometric blue defense shield/chevron emblem
        const cx = x + w / 2;
        const cy = y + h / 2;
        const sr = Math.min(w, h) * 0.26;
        ctx.save();
        ctx.fillStyle = 'rgba(56, 189, 248, 0.36)';
        ctx.strokeStyle = '#e0f7ff';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(cx, cy - sr);
        ctx.lineTo(cx + sr * 0.9, cy - sr * 0.38);
        ctx.lineTo(cx + sr * 0.72, cy + sr * 0.55);
        ctx.lineTo(cx, cy + sr);
        ctx.lineTo(cx - sr * 0.72, cy + sr * 0.55);
        ctx.lineTo(cx - sr * 0.9, cy - sr * 0.38);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else if (key === 'tile_telin' || key === 'tile_telout') {
        // ===== PAIRED TUNNEL CHANNEL TILE (Uppercase Letter A / B / C...) =====
        const ch = this.channelTileMap.get(`${col},${row}`);
        const letter = ch ? ch.letter : (key === 'tile_telin' ? 'A' : 'A');
        const colHex = ch ? ch.color : '#c084fc';
        const isHl = this.hoverChannelLetter && this.hoverChannelLetter === letter;

        ctx.save();
        if (isHl) {
          ctx.shadowColor = colHex;
          ctx.shadowBlur = 12;
        }
        roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 5);
        ctx.fillStyle = isHl ? `${colHex}44` : `${colHex}24`;
        ctx.fill();
        ctx.strokeStyle = colHex;
        ctx.setLineDash(key === 'tile_telin' ? [] : [4, 2.5]);
        ctx.lineWidth = isHl ? 2.2 : 1.5;
        ctx.stroke();
        ctx.setLineDash([]);

        // Bold Uppercase Letter (A, B, C...)
        ctx.font = `800 ${w >= 42 ? 17 : 13}px ${MONO}`;
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(letter, x + w / 2, y + h / 2 + 0.5);

        // Subtle direction corner pip: IN = top-left hollow dot, OUT = bottom-right filled arrow triangle
        ctx.fillStyle = colHex;
        if (key === 'tile_telin') {
          ctx.beginPath();
          ctx.arc(x + 8, y + 8, 2.6, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(x + w - 6, y + h - 9);
          ctx.lineTo(x + w - 6, y + h - 5);
          ctx.lineTo(x + w - 10, y + h - 7);
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      } else if (key === 'tile_hole') {
        // ===== PIT / VOID (No Text) =====
        roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 3);
        ctx.fillStyle = '#04060a';
        ctx.fill();
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
        ctx.stroke();
        roundRect(ctx, x + 5, y + 5, w - 10, h - 10, 2);
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
        ctx.stroke();
      } else if (buildable === 'MELEE') {
        // ===== MELEE GROUND: Deep Recessed Dark-Charcoal Floor (Unmistakably Lower Than High Ground) =====
        const isInkTile = key === 'tile_character';
        roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 2.5);
        ctx.fillStyle = isInkTile ? '#1e1c24' : '#181e27';
        ctx.fill();

        // Deep top-edge inner recess shadow (visual depth well below high-ground slabs!)
        ctx.fillStyle = 'rgba(5, 8, 13, 0.65)';
        ctx.fillRect(x + 2, y + 1.5, w - 4, 4);

        // Subtle recessed diagonal floor groove pattern
        if (w >= 32) {
          ctx.save();
          roundRect(ctx, x + 2, y + 2, w - 4, h - 4, 2);
          ctx.clip();
          ctx.strokeStyle = isInkTile ? 'rgba(245, 158, 11, 0.14)' : 'rgba(148, 163, 184, 0.05)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x + 6, y + h - 6);
          ctx.lineTo(x + w - 6, y + 6);
          ctx.stroke();
          ctx.restore();
        }

        roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 2.5);
        ctx.strokeStyle = isInkTile ? 'rgba(217, 119, 6, 0.52)' : '#2a3647';
        ctx.lineWidth = isInkTile ? 1.2 : 1;
        ctx.stroke();

        // Crisp subtle ground anchor dot (or subtle ink-block inner frame for 涤墨作战 字格)
        if (w >= 34) {
          if (isInkTile) {
            roundRect(ctx, x + 6, y + 6, w - 12, h - 12, 2);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.24)';
            ctx.setLineDash([3, 3]);
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.setLineDash([]);
          } else {
            ctx.fillStyle = 'rgba(148, 163, 184, 0.14)';
            ctx.beginPath();
            ctx.arc(x + w / 2, y + h / 2, 1.8, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else if (key === 'tile_floor' || key === 'tile_road') {
        // ===== WALKABLE NON-DEPLOYABLE FLOOR =====
        roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 2.5);
        ctx.fillStyle = '#10151d';
        ctx.fill();
        ctx.strokeStyle = 'rgba(42, 54, 71, 0.55)';
        ctx.lineWidth = 1;
        ctx.stroke();
      } else {
        // ===== UNBUILDABLE WALL / VOID =====
        roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 2.5);
        ctx.fillStyle = '#070a0f';
        ctx.fill();

        ctx.save();
        roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 2);
        ctx.clip();
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.045)';
        ctx.lineWidth = 1;
        for (let s = -h; s < w + h; s += 9) {
          ctx.beginPath();
          ctx.moveTo(x + s, y + h);
          ctx.lineTo(x + s + h, y);
          ctx.stroke();
        }
        ctx.restore();

        roundRect(ctx, x + 1, y + 1, w - 2, h - 2, 2.5);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
        ctx.stroke();
      }

      // ===== FORBIDDEN TILE (global_forbid_location): Vivid crimson-amber hazard stripes + bold red X =====
      if (isForbid) {
        ctx.save();
        roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 4);
        ctx.fillStyle = 'rgba(244, 63, 94, 0.28)';
        ctx.fill();
        ctx.clip();
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.38)';
        ctx.lineWidth = 3;
        for (let s = -h; s < w + h; s += 11) {
          ctx.beginPath();
          ctx.moveTo(x + s, y + h + 2);
          ctx.lineTo(x + s + h, y - 2);
          ctx.stroke();
        }
        ctx.restore();

        // Bold crimson X
        ctx.save();
        ctx.strokeStyle = '#fb7185';
        ctx.lineWidth = 2.4;
        ctx.lineCap = 'round';
        const ins = Math.max(7, Math.round(w * 0.22));
        ctx.beginPath();
        ctx.moveTo(x + ins, y + ins);
        ctx.lineTo(x + w - ins, y + h - ins);
        ctx.moveTo(x + w - ins, y + ins);
        ctx.lineTo(x + ins, y + h - ins);
        ctx.stroke();

        roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 4);
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.restore();
      }

      // ===== SELECTION / HOVER / SHAKE HIGHLIGHT =====
      if (isShaking) {
        roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 4);
        ctx.fillStyle = 'rgba(244, 63, 94, 0.42)';
        ctx.fill();
        ctx.strokeStyle = '#fb7185';
        ctx.lineWidth = 2.4;
        ctx.stroke();
      } else if (isSelected || isHover) {
        roundRect(ctx, x + 1.5, y + 1.5, w - 3, h - 3, 4);
        ctx.strokeStyle = isSelected ? '#5ce1ff' : 'rgba(92, 225, 255, 0.58)';
        ctx.lineWidth = isSelected ? 2 : 1.2;
        ctx.stroke();
      }
      ctx.lineWidth = 1;

      if (isHover && w >= 32 && !key.startsWith('tile_start') && key !== 'tile_end') {
        ctx.font = `600 9px ${MONO}`;
        ctx.fillStyle = 'rgba(237, 242, 247, 0.65)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${col},${row}`, x + w / 2, y + 9);
      }
    }

    _drawDragHighlights(ctx) {
      const ds = this.dragState;
      if (!ds || !this.map) return;
      ctx.save();
      for (let r = 0; r < this.map.height; r++) {
        for (let c = 0; c < this.map.width; c++) {
          const check = this.isTileLegalForPosition(c, r, ds.position);
          const isTarget = ds.hoverTile && ds.hoverTile.col === c && ds.hoverTile.row === r;
          const rect = this._tileToRect(c, r);
          if (check.ok) {
            roundRect(ctx, rect.x + 2, rect.y + 2, rect.w - 4, rect.h - 4, 4);
            ctx.fillStyle = isTarget ? 'rgba(16, 185, 129, 0.44)' : 'rgba(16, 185, 129, 0.16)';
            ctx.fill();
            ctx.strokeStyle = isTarget ? '#6ee7b7' : 'rgba(52, 211, 153, 0.65)';
            ctx.lineWidth = isTarget ? 2.2 : 1.1;
            ctx.setLineDash(isTarget ? [] : [4, 3]);
            ctx.stroke();
          } else if (isTarget) {
            roundRect(ctx, rect.x + 2, rect.y + 2, rect.w - 4, rect.h - 4, 4);
            ctx.fillStyle = 'rgba(244, 63, 94, 0.36)';
            ctx.fill();
            ctx.strokeStyle = '#fb7185';
            ctx.lineWidth = 2;
            ctx.setLineDash([]);
            ctx.stroke();
          }
        }
      }
      ctx.setLineDash([]);
      ctx.restore();
    }

    _drawSquadPortraits(ctx, threatenedTiles) {
      const { cell } = this.layout;
      const icons = window.MujicaIcons || window.MujicaAvatars;
      const portraitSize = Math.min(48, Math.max(24, cell - 6));
      const skillBadgeSize = Math.min(22, Math.max(14, Math.round(portraitSize * 0.46)));
      const threatSet = threatenedTiles || new Set();

      for (const m of this.squadMarkers) {
        if (!Array.isArray(m.tile) || m.tile.length < 2) continue;
        const c = Number(m.tile[0]);
        const r = Number(m.tile[1]);
        if (c < 0 || c >= this.map.width || r < 0 || r >= this.map.height) continue;

        const rect = this._tileToRect(c, r);
        const px = Math.round(rect.x + (rect.w - portraitSize) / 2);
        const py = Math.round(rect.y + (rect.h - portraitSize) / 2);
        const isActiveOp = this.selectedOpId && (m.charId === this.selectedOpId || m.unitId === this.selectedOpId);
        const isOriginTile = this.selectedTile && this.selectedTile.col === c && this.selectedTile.row === r;
        const isDeployed = m.deployed !== false;

        if (!isDeployed) {
          // Skip ghost for already-retreated operators so empty tiles stay clean
          if (m.retreated) continue;
          // Planned / upcoming slot: calm translucent ghost portrait + deploy frame pip
          ctx.save();
          ctx.globalAlpha = isActiveOp ? 0.65 : 0.38;
          if (icons) {
            icons.drawAvatar(ctx, {
              charId: m.charId || m.unitId,
              nameZh: m.nameZh || m.unitId,
              profession: m.profession,
              rarity: m.rarity || 6,
              x: px + 2,
              y: py + 2,
              size: portraitSize - 4,
              radius: 6,
              showRarityStripe: false,
              borderColor: 'rgba(148, 163, 184, 0.55)',
              borderWidth: 1,
            });
          }
          ctx.globalAlpha = 0.85;
          if (m.deployFrame != null && cell >= 36) {
            const tag = `${m.deployFrame}帧`;
            ctx.font = `700 8.5px ${MONO}`;
            const tw = ctx.measureText(tag).width + 6;
            const tx = rect.x + (rect.w - tw) / 2;
            const ty = rect.y + rect.h - 13;
            ctx.fillStyle = 'rgba(10, 14, 20, 0.88)';
            roundRect(ctx, tx, ty, tw, 12, 3);
            ctx.fill();
            ctx.fillStyle = '#94a3b8';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(tag, tx + tw / 2, ty + 6.5);
          }
          ctx.restore();
          continue;
        }

        // ===== ACTIVE DEPLOYED OPERATOR =====
        // 1) Radiant Skill Active Aura Ring (Emerald / Indigo / Gold)
        if (m.skillActive) {
          const auraCol = m.skillIsPerm ? '#818cf8' : (m.skillIsBurst ? '#f59e0b' : '#10b981');
          ctx.save();
          ctx.shadowColor = auraCol;
          ctx.shadowBlur = 16;
          roundRect(ctx, px - 2.5, py - 2.5, portraitSize + 5, portraitSize + 5, 8);
          ctx.strokeStyle = auraCol;
          ctx.lineWidth = 2.6;
          ctx.stroke();
          ctx.restore();
        }

        // 2) Dark halo behind portrait so it pops cleanly over terrain & routes
        ctx.save();
        ctx.shadowColor = isActiveOp ? 'rgba(92, 225, 255, 0.55)' : 'rgba(0, 0, 0, 0.72)';
        ctx.shadowBlur = isActiveOp ? 11 : 7;
        roundRect(ctx, px - 1, py - 1, portraitSize + 2, portraitSize + 2, 7);
        ctx.fillStyle = '#080c12';
        ctx.fill();
        ctx.restore();

        // 3) Real Framed Operator Portrait
        const borderCol = (isActiveOp || isOriginTile)
          ? '#5ce1ff'
          : (m.skillActive ? (m.skillIsPerm ? '#a5b4fc' : '#34d399') : 'rgba(226, 232, 240, 0.55)');
        if (icons) {
          icons.drawAvatar(ctx, {
            charId: m.charId || m.unitId,
            nameZh: m.nameZh || m.unitId,
            profession: m.profession,
            rarity: m.rarity || 6,
            x: px,
            y: py,
            size: portraitSize,
            radius: 6,
            showRarityStripe: true,
            borderColor: borderCol,
            borderWidth: (isActiveOp || isOriginTile || m.skillActive) ? 2 : 1.4,
          });
        }

        // 4) Bottom-Right Overlapped 22x22 REAL SKILL ICON Badge!
        if (icons && icons.drawSkillIcon && cell >= 32) {
          const sx = Math.min(rect.x + rect.w - skillBadgeSize + 1, px + portraitSize - skillBadgeSize + 4);
          const sy = Math.min(rect.y + rect.h - skillBadgeSize + 1, py + portraitSize - skillBadgeSize + 4);
          icons.drawSkillIcon(ctx, {
            skillId: m.skillId || '',
            skillIndex: m.skillIndex || 1,
            x: sx,
            y: sy,
            size: skillBadgeSize,
            radius: 4,
            accentColor: m.skillActive ? '#10b981' : '#38bdf8',
            borderColor: m.skillActive ? '#6ee7b7' : '#0a0e14',
            borderWidth: m.skillActive ? 1.8 : 1.5,
          });
        }

        // 5) Friendly Sleep Status Pip (if under Titi sleep)
        if (m.sleeping) {
          ctx.save();
          ctx.fillStyle = 'rgba(245, 158, 11, 0.92)';
          roundRect(ctx, px - 2, py - 2, 18, 12, 3);
          ctx.fill();
          ctx.font = `700 8px ${MONO}`;
          ctx.fillStyle = '#1b1204';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('睡', px + 7, py + 4.5);
          ctx.restore();
        }

        // 6) Bright Cyan Directional Chevron Arrow
        const dir = isOriginTile ? this.direction : (m.direction || 'RIGHT');
        this._drawDirectionChevron(ctx, rect, dir, (isActiveOp || isOriginTile) ? '#5ce1ff' : '#38bdf8');

        // 7) Crimson Warning Border when Operator sits inside active Enemy Attack Range!
        if (threatSet.has(`${c},${r}`)) {
          ctx.save();
          roundRect(ctx, px - 3, py - 3, portraitSize + 6, portraitSize + 6, 8);
          ctx.strokeStyle = '#fb7185';
          ctx.lineWidth = 2.2;
          ctx.setLineDash([4, 2.5]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }
    }

    _drawLiveEnemies(ctx) {
      const icons = window.MujicaIcons || window.MujicaAvatars;
      const { cell } = this.layout;
      const eSize = Math.min(34, Math.max(20, Math.round(cell * 0.64)));

      // Fan overlapping enemies & nudge slightly in front of melee blockers so portraits never hide operators
      const placed = [];
      for (const e of this.liveEnemies) {
        if (!Number.isFinite(e.col) || !Number.isFinite(e.row)) continue;
        let adjCol = e.col;
        let adjRow = e.row;
        const blockingOp = this.squadMarkers.find(
          (m) => m.deployed && Array.isArray(m.tile)
            && Math.abs(Number(m.tile[0]) - adjCol) < 0.45
            && Math.abs(Number(m.tile[1]) - adjRow) < 0.45
        );
        if (blockingOp) {
          adjCol -= 0.34;
        }
        const base = this._coordToPixel(adjCol, adjRow);
        let ox = 0;
        let oy = 0;
        let overlapCount = 0;
        for (const p of placed) {
          if (Math.hypot(p.x - base.x, p.y - base.y) < eSize * 0.72) overlapCount++;
        }
        if (overlapCount > 0) {
          const ang = (overlapCount * 1.9) - 0.8;
          const dist = Math.min(18, eSize * 0.5);
          ox = Math.cos(ang) * dist;
          oy = Math.sin(ang) * dist;
        }
        const cx = base.x + ox;
        const cy = base.y + oy;
        placed.push({ x: cx, y: cy });
        this._enemyHitboxes.push({ enemy: Object.assign({}, e, { _px: cx, _py: cy, _col: adjCol, _row: adjRow }), cx, cy, r: eSize / 2 });

        const ex = Math.round(cx - eSize / 2);
        const ey = Math.round(cy - eSize / 2);
        const lv = String(e.level || 'NORMAL').toUpperCase();
        const isPinned = this.pinnedEnemyId === e.id;
        const isHov = this.hoverEnemy && this.hoverEnemy.id === e.id;
        const ringCol = (isPinned || isHov) ? '#ffffff' : (lv === 'BOSS' ? '#f43f5e' : (lv === 'ELITE' ? '#f59e0b' : '#fb7185'));

        // Subtle crimson drop shadow
        ctx.save();
        ctx.shadowColor = lv === 'BOSS' ? 'rgba(244, 63, 94, 0.72)' : 'rgba(0, 0, 0, 0.78)';
        ctx.shadowBlur = lv === 'BOSS' ? 12 : 7;
        ctx.beginPath();
        ctx.arc(cx, cy, eSize / 2 + 1, 0, Math.PI * 2);
        ctx.fillStyle = '#090b10';
        ctx.fill();
        ctx.restore();

        // Real 32x32 Enemy Portrait in crimson-framed circle
        if (icons && icons.drawEnemyIcon) {
          icons.drawEnemyIcon(ctx, {
            enemyId: e.enemyId,
            name: e.name,
            level: lv,
            x: ex,
            y: ey,
            size: eSize,
            circle: true,
            borderColor: ringCol,
            borderWidth: lv === 'BOSS' ? 2.4 : 1.8,
          });
        }

        // Sleek Mini HP Bar right under enemy circle
        const hpRatio = Math.max(0.05, Math.min(1, Number(e.hpRatio != null ? e.hpRatio : 1)));
        const barW = Math.max(22, Math.round(eSize * 0.88));
        const barH = 4;
        const bx = Math.round(cx - barW / 2);
        const by = ey + eSize + 2;
        ctx.fillStyle = 'rgba(8, 11, 17, 0.92)';
        roundRect(ctx, bx - 1, by - 1, barW + 2, barH + 2, 2);
        ctx.fill();
        ctx.fillStyle = lv === 'BOSS' ? '#f43f5e' : '#fb7185';
        roundRect(ctx, bx, by, Math.max(2, Math.round(barW * hpRatio)), barH, 1.5);
        ctx.fill();

        // Live Status Dot (sleep / root / slow / burst / teleport)
        if (e.status) {
          const stColors = {
            sleep: '#f59e0b',
            burst: '#a78bfa',
            teleport: '#eab308',
            root: '#38bdf8',
            slow: '#22d3ee',
          };
          const dotCol = stColors[e.status] || '#a78bfa';
          ctx.fillStyle = '#090b10';
          ctx.beginPath();
          ctx.arc(ex + eSize - 2, ey + 3, 5.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = dotCol;
          ctx.beginPath();
          ctx.arc(ex + eSize - 2, ey + 3, 3.6, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    _drawDirectionChevron(ctx, rect, dir, color) {
      const cx = rect.x + rect.w / 2;
      const cy = rect.y + rect.h / 2;
      const d = String(dir || 'RIGHT').toUpperCase();
      let ax = cx;
      let ay = cy;
      let ang = 0;
      const inset = 2.5;
      if (d === 'UP') { ay = rect.y + inset; ang = -Math.PI / 2; }
      else if (d === 'DOWN') { ay = rect.y + rect.h - inset; ang = Math.PI / 2; }
      else if (d === 'LEFT') { ax = rect.x + inset; ang = Math.PI; }
      else { ax = rect.x + rect.w - inset; ang = 0; }

      ctx.save();
      ctx.translate(ax, ay);
      ctx.rotate(ang);
      ctx.fillStyle = color;
      ctx.strokeStyle = '#080c12';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(6, 0);
      ctx.lineTo(-3.5, -5);
      ctx.lineTo(-1.2, 0);
      ctx.lineTo(-3.5, 5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    _drawOperatorHoverTag(ctx, m) {
      const rect = this._tileToRect(Number(m.tile[0]), Number(m.tile[1]));
      const stateTag = m.skillActive ? ' · 技能中' : (m.deployed === false ? ' · 未下' : '');
      const text = `${m.nameZh || m.unitId} ${m.skillIndex || 1}技${stateTag} (${m.tile[0]},${m.tile[1]})`;
      ctx.font = `600 11px ${FONT}`;
      const tw = ctx.measureText(text).width + 16;
      const th = 22;
      const bx = Math.max(8, Math.min(this.W - tw - 8, rect.x + rect.w / 2 - tw / 2));
      const by = Math.max(8, rect.y - th - 6);

      ctx.save();
      ctx.fillStyle = 'rgba(15, 20, 29, 0.96)';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.58)';
      roundRect(ctx, bx, by, tw, th, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#edf2f7';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, bx + tw / 2, by + th / 2 + 0.5);
      ctx.restore();
    }

    _drawRangeOverlay(ctx) {
      const origin = this.selectedTile;
      const cell = this.layout.cell;
      ctx.save();
      for (const g of this.rangeGrids) {
        const d = rotateOffset(Number(g.col || 0), Number(g.row || 0), this.direction);
        const tc = origin.col + d.col;
        const tr = origin.row + d.row;
        if (tc < 0 || tc >= this.map.width || tr < 0 || tr >= this.map.height) continue;
        const rect = this._tileToRect(tc, tr);
        const isSelf = d.col === 0 && d.row === 0;
        roundRect(ctx, rect.x + 2, rect.y + 2, rect.w - 4, rect.h - 4, 4);
        ctx.fillStyle = isSelf ? 'rgba(56, 189, 248, 0.28)' : 'rgba(56, 189, 248, 0.17)';
        ctx.fill();
        ctx.strokeStyle = isSelf ? '#5ce1ff' : 'rgba(92, 225, 255, 0.78)';
        ctx.setLineDash(isSelf ? [] : [4, 3]);
        ctx.lineWidth = isSelf ? 1.8 : 1.25;
        ctx.stroke();
      }
      ctx.setLineDash([]);
      ctx.lineWidth = 1;

      const hasMarker = this.squadMarkers.some(
        (m) => Array.isArray(m.tile) && Number(m.tile[0]) === origin.col && Number(m.tile[1]) === origin.row
      );
      if (!hasMarker) {
        const ctr = this._tileCenter(origin.col, origin.row);
        const ang = this.direction === 'UP' ? -Math.PI / 2 : (this.direction === 'DOWN' ? Math.PI / 2 : (this.direction === 'LEFT' ? Math.PI : 0));
        ctx.translate(ctr.x, ctr.y);
        ctx.rotate(ang);
        const r = Math.max(6, cell * 0.2);
        ctx.fillStyle = '#5ce1ff';
        ctx.beginPath();
        ctx.moveTo(r, 0);
        ctx.lineTo(-r * 0.65, -r * 0.65);
        ctx.lineTo(-r * 0.25, 0);
        ctx.lineTo(-r * 0.65, r * 0.65);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    _selectRoutesToRender() {
      if (this.hoverRouteIndex != null && this.routes[this.hoverRouteIndex]) {
        const pts = extractRoutePoints(this.routes[this.hoverRouteIndex]);
        if (pts.length >= 2) {
          return [{ idx: this.hoverRouteIndex, pts, alpha: 0.95, width: 2.8, spotlight: true }];
        }
      }

      if (this.routeMode === 'single') {
        const idx = Number(this.routeFilter);
        if (Number.isFinite(idx) && this.routes[idx]) {
          const pts = extractRoutePoints(this.routes[idx]);
          if (pts.length >= 2) return [{ idx, pts, alpha: 0.92, width: 2.6, spotlight: true }];
        }
        return [];
      }

      const unique = [];
      const seenGeom = new Set();
      this.routes.forEach((rt, idx) => {
        const pts = extractRoutePoints(rt);
        if (pts.length < 2) return;
        const geomSig = pts.map((p) => `${p.c},${p.r}`).join('>');
        if (seenGeom.has(geomSig)) return;
        seenGeom.add(geomSig);
        const startEndSig = `${pts[0].c},${pts[0].r}->${pts[pts.length - 1].c},${pts[pts.length - 1].r}`;
        const weight = (this.routeWeights && this.routeWeights.get(idx)) || 1;
        unique.push({ idx, pts, startEndSig, weight });
      });

      if (this.routeMode === 'all_faint') {
        return unique.map((u) => ({ idx: u.idx, pts: u.pts, alpha: 0.24, width: 1.4, spotlight: false }));
      }

      unique.sort((a, b) => (b.weight - a.weight) || (a.idx - b.idx));
      const picked = [];
      const usedCorridors = new Set();
      for (const u of unique) {
        if (picked.length >= 3) break;
        if (!usedCorridors.has(u.startEndSig)) {
          usedCorridors.add(u.startEndSig);
          picked.push({ idx: u.idx, pts: u.pts, alpha: 0.56, width: 2.0, spotlight: false });
        }
      }
      for (const u of unique) {
        if (picked.length >= 3) break;
        if (!picked.some((p) => p.idx === u.idx)) {
          picked.push({ idx: u.idx, pts: u.pts, alpha: 0.44, width: 1.7, spotlight: false });
        }
      }
      return picked;
    }

    _drawRoutes(ctx) {
      const list = this._selectRoutesToRender();
      list.forEach((entry, order) => {
        const { pts, alpha, width, spotlight } = entry;
        const col = ROUTE_PALETTE[(spotlight ? entry.idx : order) % ROUTE_PALETTE.length];

        ctx.save();
        ctx.strokeStyle = col;
        ctx.lineWidth = width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.globalAlpha = alpha;

        for (let i = 1; i < pts.length; i++) {
          const a = this._tileCenter(pts[i - 1].c, pts[i - 1].r);
          const b = this._tileCenter(pts[i].c, pts[i].r);
          const isTeleport = pts[i].meta && (pts[i].meta.type === 'APPEAR_AT_POS' || pts[i - 1].meta.type === 'DISAPPEAR');
          ctx.setLineDash(isTeleport ? [5, 5] : []);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();

          const segLen = Math.hypot(b.x - a.x, b.y - a.y);
          if (segLen >= 28 && (spotlight || this.routeMode === 'clean')) {
            const mx = (a.x + b.x) / 2;
            const my = (a.y + b.y) / 2;
            const ang = Math.atan2(b.y - a.y, b.x - a.x);
            ctx.setLineDash([]);
            ctx.fillStyle = col;
            ctx.beginPath();
            ctx.moveTo(mx + Math.cos(ang) * 5, my + Math.sin(ang) * 5);
            ctx.lineTo(mx + Math.cos(ang + 2.45) * 4.2, my + Math.sin(ang + 2.45) * 4.2);
            ctx.lineTo(mx + Math.cos(ang - 2.45) * 4.2, my + Math.sin(ang - 2.45) * 4.2);
            ctx.closePath();
            ctx.fill();
          }
        }

        if (spotlight || this.routeMode === 'clean') {
          ctx.globalAlpha = Math.min(1, alpha + 0.25);
          for (const p of pts) {
            if (this.channelTileMap.has(`${p.c},${p.r}`)) continue;
            const ctr = this._tileCenter(p.c, p.r);
            const wType = p.wait ? p.wait.type : (p.meta ? p.meta.type : '');
            if (wType === 'WAIT_CURRENT_FRAGMENT_TIME' || wType === 'WAIT_FOR_SECONDS' || wType === 'WAIT_CURRENT_WAVE_TIME') {
              ctx.fillStyle = '#f59e0b';
              ctx.beginPath();
              ctx.arc(ctr.x, ctr.y, 4, 0, Math.PI * 2);
              ctx.fill();
              ctx.strokeStyle = '#0a0e14';
              ctx.lineWidth = 1.2;
              ctx.stroke();
            } else if (wType === 'DISAPPEAR' || wType === 'APPEAR_AT_POS') {
              ctx.fillStyle = '#a78bfa';
              ctx.beginPath();
              ctx.arc(ctr.x, ctr.y, 4.5, 0, Math.PI * 2);
              ctx.fill();
              ctx.strokeStyle = '#fff';
              ctx.lineWidth = 1.2;
              ctx.stroke();
            }
          }
        }
        ctx.restore();
      });
    }

    _drawChannelLines(ctx) {
      const { cell } = this.layout;
      const opCenters = (this.squadMarkers || [])
        .filter((m) => Array.isArray(m.tile) && m.tile.length >= 2)
        .map((m) => this._tileCenter(Number(m.tile[0]), Number(m.tile[1])));

      for (let i = 0; i < this.channelPairs.length; i++) {
        const pair = this.channelPairs[i];
        const aRaw = this._tileCenter(pair.inTile[0], pair.inTile[1]);
        const bRaw = this._tileCenter(pair.outTile[0], pair.outTile[1]);
        const isHl = this.hoverChannelLetter === pair.letter;
        const dxRaw = bRaw.x - aRaw.x;
        const dyRaw = bRaw.y - aRaw.y;
        const lenRaw = Math.max(1, Math.hypot(dxRaw, dyRaw));
        // Trim endpoints to tile borders so connector line never crosses over tile letters A/B
        const trim = Math.min(cell * 0.44, lenRaw * 0.25);
        const a = { x: aRaw.x + (dxRaw / lenRaw) * trim, y: aRaw.y + (dyRaw / lenRaw) * trim };
        const b = { x: bRaw.x - (dxRaw / lenRaw) * trim, y: bRaw.y - (dyRaw / lenRaw) * trim };

        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.max(1, Math.hypot(dx, dy));
        // Normal vector consistently pointing outward (up for upper pair, down for lower pair)
        let nx = -dy / len;
        let ny = dx / len;
        if (ny > 0) { nx = -nx; ny = -ny; } // ensure (nx, ny) points UP on screen
        const dirSign = i % 2 === 0 ? 1 : -1;
        const bend = Math.min(34, len * 0.09) * dirSign;
        const cpx = mx + nx * bend;
        const cpy = my + ny * bend;

        const ptAt = (t) => ({
          x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * cpx + t * t * b.x,
          y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * cpy + t * t * b.y,
        });

        ctx.save();
        ctx.strokeStyle = pair.color;
        ctx.globalAlpha = this.hoverChannelLetter ? (isHl ? 0.96 : 0.24) : 0.72;
        ctx.lineWidth = isHl ? 2.6 : 1.75;
        ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cpx, cpy, b.x, b.y);
        ctx.stroke();
        ctx.setLineDash([]);

        // Arrowhead near exit border (t = 0.95)
        const tA = 0.95;
        const tip = ptAt(tA);
        const dax = 2 * (1 - tA) * (cpx - a.x) + 2 * tA * (b.x - cpx);
        const day = 2 * (1 - tA) * (cpy - a.y) + 2 * tA * (b.y - cpy);
        const aAng = Math.atan2(day, dax);
        ctx.fillStyle = pair.color;
        ctx.beginPath();
        ctx.moveTo(tip.x + Math.cos(aAng) * 6, tip.y + Math.sin(aAng) * 6);
        ctx.lineTo(tip.x + Math.cos(aAng + 2.5) * 5, tip.y + Math.sin(aAng + 2.5) * 5);
        ctx.lineTo(tip.x + Math.cos(aAng - 2.5) * 5, tip.y + Math.sin(aAng - 2.5) * 5);
        ctx.closePath();
        ctx.fill();

        // Pick an uncluttered position along the arc for the channel letter pill (avoids hiding behind operators)
        let bestPt = ptAt(0.5);
        let bestClear = -1;
        for (const candT of [0.5, 0.72, 0.28, 0.80, 0.20]) {
          const p = ptAt(candT);
          let minD = 9999;
          for (const oc of opCenters) {
            const d = Math.hypot(p.x - oc.x, p.y - oc.y);
            if (d < minD) minD = d;
          }
          if (minD >= cell * 0.95) { bestPt = p; break; }
          if (minD > bestClear) { bestClear = minD; bestPt = p; }
        }

        // Circular channel letter pill
        ctx.fillStyle = '#0c111b';
        ctx.beginPath();
        ctx.arc(bestPt.x, bestPt.y, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = pair.color;
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.font = `800 10.5px ${MONO}`;
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(pair.letter, bestPt.x, bestPt.y + 0.5);
        ctx.restore();
      }
    }

    _drawEnemyAttackRanges(ctx) {
      const threatened = new Set();
      const targets = [];
      const seen = new Set();

      const addTarget = (e, pinned, colOverride, rowOverride) => {
        if (!e) return;
        const col = colOverride != null ? colOverride : e.col;
        const row = rowOverride != null ? rowOverride : e.row;
        if (!Number.isFinite(col) || !Number.isFinite(row)) return;
        const key = `${e.id || e.enemyId}@${col.toFixed(2)},${row.toFixed(2)}`;
        if (seen.has(key)) return;
        seen.add(key);
        targets.push({
          enemyId: e.enemyId || e.id,
          name: e.name || e.enemyId,
          col,
          row,
          rangeRadius: Number(e.rangeRadius || 0),
          baseRangeRadius: Number(e.baseRangeRadius || e.rangeRadius || 0),
          rangeMul: Number(e.rangeMul || 1),
          applyWay: String(e.applyWay || '').toUpperCase(),
          pinned: Boolean(pinned),
        });
      };

      // 1) All live ranged enemies if toggle is ON
      if (this.showAllEnemyRanges && this.liveEnemies) {
        for (const e of this.liveEnemies) {
          if (Number(e.rangeRadius || 0) > 0) addTarget(e, false);
        }
      }
      // 2) Pinned enemy on map (follows live playhead!)
      if (this.pinnedEnemyId && this.liveEnemies) {
        const pe = this.liveEnemies.find((e) => e.id === this.pinnedEnemyId || e.enemyId === this.pinnedEnemyId);
        if (pe) addTarget(pe, true);
      }
      // 3) Hovered enemy on map
      if (this.hoverEnemy) {
        addTarget(this.hoverEnemy, false);
      }
      // 4) Preview enemy from right `关卡敌人` panel
      if (this.previewEnemySpec) {
        const liveMatch = (this.liveEnemies || []).find((e) => e.enemyId === this.previewEnemySpec.enemyId);
        if (liveMatch) {
          addTarget(Object.assign({}, liveMatch, this.previewEnemySpec), true);
        } else if (this.hoverTile) {
          addTarget(this.previewEnemySpec, true, this.hoverTile.col, this.hoverTile.row);
        } else if (this.selectedTile) {
          addTarget(this.previewEnemySpec, true, this.selectedTile.col, this.selectedTile.row);
        } else if (this.map) {
          addTarget(this.previewEnemySpec, true, Math.floor(this.map.width / 2), Math.floor(this.map.height / 2));
        }
      }

      if (!targets.length) return threatened;
      const { cell } = this.layout;

      for (const t of targets) {
        const ctr = this._coordToPixel(t.col, t.row);
        const radiusTiles = t.rangeRadius > 0 ? t.rangeRadius : 0.65;
        const radiusPx = radiusTiles * cell;
        const isRanged = t.rangeRadius > 0;
        const boosted = t.rangeMul > 1.01;

        // Track operators inside this enemy's attack radius!
        for (const m of this.squadMarkers) {
          if (!m.deployed || !Array.isArray(m.tile)) continue;
          const dist = Math.hypot(Number(m.tile[0]) - t.col, Number(m.tile[1]) - t.row);
          if (dist <= radiusTiles + 0.15) {
            threatened.add(`${m.tile[0]},${m.tile[1]}`);
          }
        }

        ctx.save();
        const grad = ctx.createRadialGradient(ctr.x, ctr.y, 4, ctr.x, ctr.y, radiusPx);
        grad.addColorStop(0, isRanged ? 'rgba(244, 63, 94, 0.22)' : 'rgba(245, 158, 11, 0.22)');
        grad.addColorStop(0.75, isRanged ? 'rgba(244, 63, 94, 0.11)' : 'rgba(245, 158, 11, 0.10)');
        grad.addColorStop(1, isRanged ? 'rgba(244, 63, 94, 0.03)' : 'rgba(245, 158, 11, 0.02)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(ctr.x, ctr.y, radiusPx, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = boosted ? '#f43f5e' : (isRanged ? '#fb7185' : '#fbbf24');
        ctx.lineWidth = t.pinned ? 2.1 : 1.5;
        ctx.setLineDash(isRanged ? [6, 4] : [3, 3]);
        ctx.beginPath();
        ctx.arc(ctr.x, ctr.y, radiusPx, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);

        // Compact range tag pinned right on the top rim of the circle
        const lbl = isRanged
          ? `${t.rangeRadius.toFixed(1)}格${boosted ? ` ×${Number(t.rangeMul.toFixed(1))}` : ''}`
          : '近战';
        ctx.font = `700 10px ${MONO}`;
        const tw = ctx.measureText(lbl).width + 10;
        const bx = Math.max(6, Math.min(this.W - tw - 6, ctr.x - tw / 2));
        const by = Math.max(6, ctr.y - radiusPx - 9);
        ctx.fillStyle = 'rgba(24, 10, 16, 0.92)';
        ctx.strokeStyle = boosted ? '#f43f5e' : '#fb7185';
        ctx.lineWidth = 1;
        roundRect(ctx, bx, by, tw, 17, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#ffe4e6';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(lbl, bx + tw / 2, by + 9);
        ctx.restore();
      }
      return threatened;
    }

    _drawUserLines(ctx) {
      const all = this._drawingLine ? this.userLines.concat([this._drawingLine]) : this.userLines;
      for (const ln of all) {
        const a = this._coordToPixel(ln.c0, ln.r0);
        const b = this._coordToPixel(ln.c1, ln.r1);
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        const col = ln.color || '#fbbf24';

        ctx.save();
        ctx.shadowColor = 'rgba(251, 191, 36, 0.45)';
        ctx.shadowBlur = 6;
        ctx.strokeStyle = col;
        ctx.lineWidth = 2.6;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();

        // Crisp arrowhead at tip
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.moveTo(b.x + Math.cos(ang) * 4, b.y + Math.sin(ang) * 4);
        ctx.lineTo(b.x + Math.cos(ang + 2.55) * 10, b.y + Math.sin(ang + 2.55) * 10);
        ctx.lineTo(b.x + Math.cos(ang - 2.55) * 10, b.y + Math.sin(ang - 2.55) * 10);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }

    _drawEnemyHoverTag(ctx, e) {
      const rTxt = Number(e.rangeRadius || 0) > 0
        ? ` · 射程 ${Number(e.rangeRadius).toFixed(1)}格${Number(e.rangeMul || 1) > 1.01 ? ` (×${Number(e.rangeMul).toFixed(1)})` : ''}`
        : ' · 近战';
      const text = `${e.name || e.enemyId}${rTxt}`;
      ctx.font = `600 11px ${FONT}`;
      const tw = ctx.measureText(text).width + 16;
      const th = 22;
      const bx = Math.max(8, Math.min(this.W - tw - 8, (e._px || 100) - tw / 2));
      const by = Math.max(8, (e._py || 60) - 34);
      ctx.save();
      ctx.fillStyle = 'rgba(26, 11, 17, 0.96)';
      ctx.strokeStyle = 'rgba(251, 113, 133, 0.72)';
      roundRect(ctx, bx, by, tw, th, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffe4e6';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, bx + tw / 2, by + th / 2 + 0.5);
      ctx.restore();
    }
  }

  window.MujicaTacticalMap = MujicaTacticalMap;
}());
