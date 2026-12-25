'use strict';
/**
 * Mujica CC Studio — Electron 35 Main Process
 *
 * Security & Privilege:
 *  - Main app runs strictly as `asInvoker` (preserves Windows UIPI drag-and-drop).
 *  - `contextIsolation: true`, `nodeIntegration: false`, locked `window.mujicaStudio` IPC.
 *  - Portable `userdata/` beside the executable (packaged) or `studio/userdata/` (dev).
 *  - Startup `%TEMP%` / archive-viewer guard warns user before any data loss can occur.
 *  - Read-only `node:sqlite` client DB via native OS paths (never unencoded `file://` URLs).
 */
const fs = require('node:fs');
const path = require('node:path');

const { openClientDb, normalizeMapData } = require('./db/client_db');
const sim = require('./sim');
const roster = require('./roster');
const io = require('./io');
const runtime = require('./runtime');
const { createHudWindow } = require('./hud/hud_window.cjs');

const ALLOWED_EXTERNAL_PREFIXES = Object.freeze([
  'https://map.ark-nights.com/',
  'https://prts.wiki/',
]);

const AVATAR_FILENAME_RE = /^[A-Za-z0-9_.-]+$/;
const SKILL_FILENAME_RE = /^[A-Za-z0-9_.\[\]-]+$/;
const ASSET_KINDS = Object.freeze(['avatars', 'skills', 'enemies']);
const VALID_HUD_MODES = new Set(['spotlight', 'strip']);

const ACTION_LABEL_ZH = Object.freeze({
  deploy: '部署',
  skill: '技能',
  auto_skill: '技能',
  retreat: '撤退',
  cancel_skill: '手动关闭',
});

// ---------------------------------------------------------------------------
// CLI flag & URL helpers
// ---------------------------------------------------------------------------

function parseCliFlags(argv = process.argv) {
  const out = {
    captureUi: null,
    captureTab: null,
    capturePlaybook: null,
    captureHud: null,
    captureHudMode: null,
    skipTempGuard: false,
  };
  for (const raw of (argv || [])) {
    const a = String(raw || '');
    const mUi = a.match(/^--capture-ui=(.+)$/);
    if (mUi) { out.captureUi = mUi[1].replace(/^"|"$/g, ''); continue; }
    const mTab = a.match(/^--capture-tab=(.+)$/);
    if (mTab) { out.captureTab = mTab[1].replace(/^"|"$/g, ''); continue; }
    const mPb = a.match(/^--capture-playbook=(.+)$/);
    if (mPb) { out.capturePlaybook = mPb[1].replace(/^"|"$/g, ''); continue; }
    const mHud = a.match(/^--capture-hud=(.+)$/);
    if (mHud) { out.captureHud = mHud[1].replace(/^"|"$/g, ''); continue; }
    const mHudMode = a.match(/^--capture-hud-mode=(.+)$/);
    if (mHudMode) {
      const cleaned = mHudMode[1].replace(/^"|"$/g, '').trim().toLowerCase();
      if (VALID_HUD_MODES.has(cleaned)) out.captureHudMode = cleaned;
      continue;
    }
    if (a === '--skip-temp-guard') { out.skipTempGuard = true; }
  }
  return out;
}

function isAllowedExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:') return null;
    const href = u.href;
    if (ALLOWED_EXTERNAL_PREFIXES.some((p) => href.startsWith(p))) return href;
    return null;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Offline `mujica-asset://` Asset Protocol Helpers (avatars / skills / enemies)
// ---------------------------------------------------------------------------

function resolveAssetDir(kind = 'avatars', isPackaged = false) {
  const safeKind = ASSET_KINDS.includes(kind) ? kind : 'avatars';
  if (isPackaged && process.resourcesPath) {
    return path.join(process.resourcesPath, safeKind);
  }
  return path.join(__dirname, '..', 'resources', safeKind);
}

function resolveAssetDirs(isPackaged = false) {
  return {
    avatars: resolveAssetDir('avatars', isPackaged),
    skills: resolveAssetDir('skills', isPackaged),
    enemies: resolveAssetDir('enemies', isPackaged),
  };
}

function resolveAvatarsDir(isPackaged = false) {
  return resolveAssetDir('avatars', isPackaged);
}

function countWebpFiles(dir) {
  try {
    if (!dir || !fs.existsSync(dir)) return 0;
    return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.webp')).length;
  } catch (_) {
    return 0;
  }
}

function countAvatars(avatarsDir) {
  return countWebpFiles(avatarsDir);
}

function parseMujicaAssetRequest(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'mujica-asset:') return { ok: false, status: 400 };
    const kind = u.hostname.toLowerCase();
    if (!ASSET_KINDS.includes(kind)) return { ok: false, status: 404 };
    const rawSegment = u.pathname.replace(/^\/+/, '');
    if (!rawSegment || rawSegment.includes('/')) return { ok: false, status: 400 };
    const fileName = decodeURIComponent(rawSegment);
    const re = kind === 'skills' ? SKILL_FILENAME_RE : AVATAR_FILENAME_RE;
    if (!re.test(fileName) || fileName.includes('..') || fileName === '.' || fileName.includes('/') || fileName.includes('\\')) {
      return { ok: false, status: 400 };
    }
    return { ok: true, kind, fileName };
  } catch (_) {
    return { ok: false, status: 400 };
  }
}

function parseAvatarAssetRequest(rawUrl) {
  const parsed = parseMujicaAssetRequest(rawUrl);
  if (!parsed.ok) return parsed;
  if (parsed.kind !== 'avatars') return { ok: false, status: 404 };
  return { ok: true, fileName: parsed.fileName };
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractAvatarInitials(charId) {
  const raw = String(charId || '').replace(/\.webp$/i, '').trim();
  const stripped = raw.replace(/^(?:char|token)_\d+_/i, '') || raw;
  const cleaned = stripped.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (cleaned.length >= 2) return cleaned.slice(0, 2);
  if (cleaned.length === 1) return cleaned;
  return 'OP';
}

function buildAvatarPlaceholderSvg(charId) {
  const initials = escapeXml(extractAvatarInitials(charId));
  const codeRaw = String(charId || '').replace(/\.webp$/i, '').replace(/^(?:char|token)_\d+_/i, '').toUpperCase();
  const shortTag = escapeXml((codeRaw.replace(/[^A-Za-z0-9]/g, '') || 'RHODES').slice(0, 7));
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">',
    '<defs>',
    '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0%" stop-color="#151f30"/>',
    '<stop offset="100%" stop-color="#0b111b"/>',
    '</linearGradient>',
    '</defs>',
    '<rect width="96" height="96" rx="8" fill="url(#bg)"/>',
    '<rect x="2" y="2" width="92" height="92" rx="6" fill="none" stroke="#25354d" stroke-width="1.5"/>',
    '<path d="M10 18 V10 H18 M78 10 H86 V18 M86 78 V86 H78 M18 86 H10 V78" fill="none" stroke="#38bdf8" stroke-width="2" stroke-opacity="0.75"/>',
    '<rect x="24" y="75" width="48" height="2" rx="1" fill="#38bdf8" fill-opacity="0.45"/>',
    `<text x="48" y="54" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="30" font-weight="700" letter-spacing="1.5" fill="#e2e8f0">${initials}</text>`,
    `<text x="48" y="70" text-anchor="middle" font-family="Consolas, monospace" font-size="9" font-weight="600" letter-spacing="1" fill="#7dd3fc" fill-opacity="0.85">${shortTag}</text>`,
    '</svg>',
  ].join('');
}

function buildSkillPlaceholderSvg(skillId) {
  const clean = String(skillId || '').replace(/\.webp$/i, '').trim();
  const idxMatch = clean.match(/_(\d+)$/) || clean.match(/\[(\d+)\]$/);
  const badge = escapeXml(idxMatch ? `S${idxMatch[1]}` : 'SK');
  const codeRaw = clean.replace(/^sk(?:chr|com)_/i, '').replace(/[_[\]]+/g, '').toUpperCase();
  const shortTag = escapeXml((codeRaw || 'SKILL').slice(0, 6));
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">',
    '<defs>',
    '<linearGradient id="skbg" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0%" stop-color="#13293d"/>',
    '<stop offset="100%" stop-color="#09131f"/>',
    '</linearGradient>',
    '</defs>',
    '<rect width="64" height="64" rx="8" fill="url(#skbg)"/>',
    '<rect x="1.5" y="1.5" width="61" height="61" rx="6.5" fill="none" stroke="#38bdf8" stroke-opacity="0.55" stroke-width="1.5"/>',
    '<polygon points="32,7 55,32 32,57 9,32" fill="#0ea5e9" fill-opacity="0.12" stroke="#38bdf8" stroke-opacity="0.45" stroke-width="1.2"/>',
    `<text x="32" y="36" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="19" font-weight="800" letter-spacing="0.8" fill="#e0f2fe">${badge}</text>`,
    `<text x="32" y="51" text-anchor="middle" font-family="Consolas, monospace" font-size="8" font-weight="600" letter-spacing="0.6" fill="#7dd3fc" fill-opacity="0.85">${shortTag}</text>`,
    '</svg>',
  ].join('');
}

function buildEnemyPlaceholderSvg(enemyId) {
  const clean = String(enemyId || '').replace(/\.webp$/i, '').trim();
  const codeRaw = clean.replace(/^enemy_\d+_/i, '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const initials = escapeXml((codeRaw || 'EN').slice(0, 2));
  const shortTag = escapeXml((codeRaw || 'HOSTILE').slice(0, 6));
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">',
    '<defs>',
    '<linearGradient id="enbg" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0%" stop-color="#2b1218"/>',
    '<stop offset="100%" stop-color="#14090c"/>',
    '</linearGradient>',
    '</defs>',
    '<rect width="64" height="64" rx="8" fill="url(#enbg)"/>',
    '<rect x="1.5" y="1.5" width="61" height="61" rx="6.5" fill="none" stroke="#f43f5e" stroke-opacity="0.6" stroke-width="1.5"/>',
    '<polygon points="32,8 53,20 53,44 32,56 11,44 11,20" fill="#e11d48" fill-opacity="0.14" stroke="#fb7185" stroke-opacity="0.5" stroke-width="1.2"/>',
    '<path d="M18 18 L24 24 M46 18 L40 24 M18 46 L24 40 M46 46 L40 40" stroke="#fb7185" stroke-opacity="0.4" stroke-width="1.2"/>',
    `<text x="32" y="36" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="18" font-weight="800" letter-spacing="1" fill="#ffe4e6">${initials}</text>`,
    `<text x="32" y="51" text-anchor="middle" font-family="Consolas, monospace" font-size="8" font-weight="600" letter-spacing="0.6" fill="#fda4af" fill-opacity="0.9">${shortTag}</text>`,
    '</svg>',
  ].join('');
}

function handleMujicaAssetRequest(requestUrl, assetDirsOrAvatarsDir, overlayAssetDirs = null) {
  const parsed = parseMujicaAssetRequest(requestUrl);
  if (!parsed.ok) {
    return new Response(parsed.status === 404 ? 'Not Found' : 'Bad Request', {
      status: parsed.status,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  let bundledDir = null;
  if (typeof assetDirsOrAvatarsDir === 'string') {
    if (parsed.kind === 'avatars') {
      bundledDir = assetDirsOrAvatarsDir;
    } else {
      bundledDir = path.join(path.dirname(path.resolve(assetDirsOrAvatarsDir)), parsed.kind);
    }
  } else if (assetDirsOrAvatarsDir && typeof assetDirsOrAvatarsDir === 'object') {
    bundledDir = assetDirsOrAvatarsDir[parsed.kind] || null;
  }
  if (!bundledDir) {
    bundledDir = resolveAssetDir(parsed.kind, false);
  }

  let overlayDir = null;
  if (typeof overlayAssetDirs === 'string') {
    overlayDir = path.join(path.resolve(overlayAssetDirs), parsed.kind);
  } else if (overlayAssetDirs && typeof overlayAssetDirs === 'object') {
    overlayDir = overlayAssetDirs[parsed.kind] || null;
  }

  // Enforce path-traversal check on both roots before lookup
  const bundledRoot = path.resolve(bundledDir);
  const bundledCandidate = path.resolve(bundledRoot, parsed.fileName);
  if (!bundledCandidate.startsWith(bundledRoot + path.sep)) {
    return new Response('Forbidden', {
      status: 403,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (parsed.fileName.toLowerCase().endsWith('.webp')) {
    const resolved = io.resolveAssetFileWithOverlay(parsed.kind, parsed.fileName, bundledDir, overlayDir);
    if (resolved) {
      try {
        return new Response(fs.readFileSync(resolved.filePath), {
          status: 200,
          headers: {
            'Content-Type': 'image/webp',
            'Cache-Control': resolved.source === 'overlay' ? 'no-cache' : 'public, max-age=86400',
            'X-Mujica-Asset-Source': resolved.source,
          },
        });
      } catch (_) {
        // Fall through to crisp SVG placeholder if disk read fails
      }
    }
  }

  let svg;
  if (parsed.kind === 'skills') svg = buildSkillPlaceholderSvg(parsed.fileName);
  else if (parsed.kind === 'enemies') svg = buildEnemyPlaceholderSvg(parsed.fileName);
  else svg = buildAvatarPlaceholderSvg(parsed.fileName);

  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'no-cache',
    },
  });
}

function normalizeNodeTile(tile) {
  if (!tile) return null;
  if (Array.isArray(tile) && tile.length >= 2) {
    const col = Number(tile[0]);
    const row = Number(tile[1]);
    return Number.isFinite(col) && Number.isFinite(row) ? [col, row] : null;
  }
  if (typeof tile === 'object') {
    const col = Number(tile.col != null ? tile.col : tile.x);
    const row = Number(tile.row != null ? tile.row : tile.y);
    return Number.isFinite(col) && Number.isFinite(row) ? [col, row] : null;
  }
  return null;
}

function resolveOpSkillId(op, charId, skillIndex, clientDb) {
  if (op && op.stats && op.stats.skillId) return op.stats.skillId;
  if (op && op.skill && op.skill.skillId) return op.skill.skillId;
  if (op && op.skillId) return op.skillId;
  const presetKey = (op && op.presetId) || charId;
  if (presetKey) {
    const card = sim.presets.getPreset(presetKey);
    if (card && card.skills) {
      const sk = card.skills[skillIndex] || card.skills[String(skillIndex)] || card.skills[card.defaultSkillIndex];
      if (sk && sk.skillId) return sk.skillId;
    }
  }
  if (charId && clientDb && typeof clientDb.getOperatorBundle === 'function') {
    try {
      const bundle = clientDb.getOperatorBundle(charId);
      if (bundle && Array.isArray(bundle.skills) && bundle.skills.length) {
        const hit = bundle.skills.find((s) => Number(s.skillIndex) === Number(skillIndex))
          || bundle.skills[Math.max(0, Number(skillIndex) - 1)]
          || bundle.skills[0];
        if (hit && (hit.skillId || hit.skill_id)) return hit.skillId || hit.skill_id;
      }
    } catch (_) { /* non-fatal */ }
  }
  return null;
}

/**
 * Convert a simulated playbook (`compiledTimeline` + `playbook.actions`) into
 * dual-track nodes for both the MuMu 12 HUD and TimelineTool/Arkpart/CSV exports.
 */
function buildHudNodesFromSim(playbook, simResult, opts = {}) {
  const pb = playbook || {};
  const res = simResult || {};
  const db = (opts && typeof opts.getOperatorBundle === 'function')
    ? opts
    : (opts && opts.clientDb && typeof opts.clientDb.getOperatorBundle === 'function' ? opts.clientDb : null);

  const opsById = new Map();
  for (const o of (pb.operators || [])) {
    const uid = o.unitId || o.charId || o.presetId;
    if (uid) opsById.set(uid, o);
  }
  const actionsById = new Map();
  for (const a of (pb.actions || [])) {
    if (a && a.id) actionsById.set(a.id, a);
  }

  const reminderNodes = [];
  const pauseNodes = [];
  const canonicalNodes = [];

  const timeline = Array.isArray(res.compiledTimeline) ? res.compiledTimeline : [];
  let idx = 0;
  for (const ev of timeline) {
    if (!ev || !['deploy', 'skill', 'retreat', 'cancel_skill'].includes(ev.action)) continue;
    const op = opsById.get(ev.unitId) || {};
    const act = ev.actionId ? actionsById.get(ev.actionId) : null;
    const charId = op.charId || ev.unitId || undefined;
    const opName = op.nameZh || (op.stats && op.stats.nameZh) || ev.unitId || '干员';
    const actZh = ACTION_LABEL_ZH[ev.action] || ev.action;
    const skillIndex = Number(
      op.skillIndex
      || (op.build && op.build.skillIndex)
      || (op.stats && op.stats.build && op.stats.build.skillIndex)
      || 1
    );
    const skillId = resolveOpSkillId(op, charId, skillIndex, db);
    const tile = normalizeNodeTile(op.tile || (act && act.params && act.params.tile));
    const direction = String(op.direction || (act && act.params && act.params.direction) || 'RIGHT').toUpperCase();
    const skillTag = ev.action === 'skill' && (op.skillIndex || (op.build && op.build.skillIndex))
      ? ` ${skillIndex}技`
      : '';
    const label = `${opName}${skillTag} ${actZh}`;
    const nodeId = (act && act.id) || `n_${idx++}_${ev.frame}`;
    const frame = Math.max(0, Math.round(Number(ev.frame) || 0));
    const autoPause = Boolean(act && act.autoPause);
    const cue = (act && typeof act.cue === 'string' && act.cue.trim()) ? act.cue.trim() : '';

    reminderNodes.push({
      id: nodeId,
      frame,
      label,
      charId,
      opName,
      action: ev.action,
      skillId,
      skillIndex,
      tile,
      direction,
      autoPause,
      cue,
      detail: ev.detail || '',
    });
    if (autoPause) {
      pauseNodes.push({
        id: `p_${nodeId}`,
        sourceActionId: nodeId,
        frame,
        label: `${opName} ${actZh}前`,
        charId,
        opName,
        action: ev.action,
        skillId,
        skillIndex,
        tile,
        direction,
        autoPause: true,
        cue,
      });
    }
    canonicalNodes.push({
      frame,
      label,
      charId,
      opName,
      action: ev.action === 'skill' ? 'skill_start' : ev.action,
      skillId,
      skillIndex,
      tile,
      direction,
      autoPause,
      note: cue || ev.detail || undefined,
    });
  }

  // Fallback if simResult had no compiledTimeline yet (e.g. fixed-frame preview)
  if (!reminderNodes.length && Array.isArray(pb.actions)) {
    pb.actions.forEach((a, i) => {
      const f = Number(a.intent && a.intent.frame);
      if (!Number.isFinite(f)) return;
      const op = opsById.get(a.unitId) || {};
      const charId = op.charId || a.unitId;
      const opName = op.nameZh || (op.stats && op.stats.nameZh) || a.unitId || '干员';
      const skillIndex = Number(
        op.skillIndex
        || (op.build && op.build.skillIndex)
        || (op.stats && op.stats.build && op.stats.build.skillIndex)
        || 1
      );
      const skillId = resolveOpSkillId(op, charId, skillIndex, db);
      const tile = normalizeNodeTile(op.tile || (a.params && a.params.tile));
      const direction = String(op.direction || (a.params && a.params.direction) || 'RIGHT').toUpperCase();
      const label = `${opName} ${ACTION_LABEL_ZH[a.action] || a.action}`;
      const id = a.id || `a_${i}`;
      const autoPause = Boolean(a.autoPause);
      reminderNodes.push({
        id,
        frame: Math.round(f),
        label,
        charId,
        opName,
        action: a.action,
        skillId,
        skillIndex,
        tile,
        direction,
        autoPause,
      });
      if (autoPause) {
        pauseNodes.push({
          id: `p_${id}`,
          sourceActionId: id,
          frame: Math.round(f),
          label,
          charId,
          opName,
          action: a.action,
          skillId,
          skillIndex,
          tile,
          direction,
          autoPause: true,
        });
      }
      canonicalNodes.push({
        frame: Math.round(f),
        label,
        charId,
        opName,
        action: a.action,
        skillId,
        skillIndex,
        tile,
        direction,
        autoPause,
      });
    });
  }

  return { reminderNodes, pauseNodes, canonicalNodes };
}

function buildHudMapMini(playbook, stageBundle, explicitMapData = null, explicitForbiddenTiles = null) {
  const pb = playbook || {};
  const rawMap = explicitMapData || (pb && pb.mapData) || (stageBundle && stageBundle.mapData) || null;
  if (!rawMap) return null;
  const mapData = normalizeMapData(rawMap);
  if (!mapData || !mapData.width || !mapData.height) return null;

  const forbiddenMap = new Map();
  const pushTile = (t) => {
    const norm = normalizeNodeTile(t);
    if (norm) forbiddenMap.set(`${norm[0]},${norm[1]}`, norm);
  };

  try {
    const stageWithRunes = sim.runeEngine.applyRunesToStage(pb.stage || { options: {}, runes: [] });
    for (const t of (stageWithRunes.forbiddenTiles || [])) pushTile(t);
  } catch (_) {
    for (const t of ((pb.stage && pb.stage.forbiddenTiles) || [])) pushTile(t);
  }
  if (Array.isArray(explicitForbiddenTiles)) {
    for (const t of explicitForbiddenTiles) pushTile(t);
  }

  return {
    width: mapData.width,
    height: mapData.height,
    grid: mapData.grid,
    palette: mapData.palette,
    forbiddenTiles: [...forbiddenMap.values()],
  };
}

function normalizeCustomStageToBundle(parsedLevel, sourceTag = 'imported') {
  const stageId = parsedLevel.levelId || parsedLevel.stageId || `custom_${Date.now()}`;
  const options = Object.assign({ initialCost: 10, maxCost: 99, costIncreaseTime: 1, moveMultiplier: 0.5 }, parsedLevel.options || {});
  const moveMultiplier = Number(options.moveMultiplier != null ? options.moveMultiplier : 0.5);
  const mapData = normalizeMapData(parsedLevel.mapData);
  const routes = Array.isArray(parsedLevel.routes) ? parsedLevel.routes : [];
  const waves = Array.isArray(parsedLevel.waves) ? parsedLevel.waves : [];
  const overrides = (parsedLevel.enemyDbRefs || []).map((r) => ({
    stageId,
    enemyId: r.id,
    levelIndex: Number(r.level || 0),
    overwrittenAttrs: r.overwrittenData || null,
  }));
  return {
    stage: {
      stageId,
      code: parsedLevel.code || stageId,
      name: parsedLevel.name || parsedLevel.nameZh || stageId,
      nameZh: parsedLevel.nameZh || parsedLevel.name || stageId,
      levelId: parsedLevel.levelId || stageId,
      isCrisis: /crisis|recalrune/i.test(stageId),
      moveMultiplier,
      options,
      innateRunes: Array.isArray(parsedLevel.runes) ? parsedLevel.runes : [],
      source: sourceTag,
    },
    mapData,
    routes,
    extraRoutes: parsedLevel.extraRoutes || [],
    waves,
    branches: parsedLevel.branches || {},
    moveMultiplier,
    overrides,
    enemies: [],
    crisisRunes: [],
  };
}

// ---------------------------------------------------------------------------
// Main Electron Application
// ---------------------------------------------------------------------------

function startApp() {
  // eslint-disable-next-line global-require
  const { app, BrowserWindow, ipcMain, dialog, shell, protocol } = require('electron');
  // eslint-disable-next-line global-require
  const pkg = require('../package.json');

  // Register custom offline asset scheme before app.whenReady()
  if (protocol && typeof protocol.registerSchemesAsPrivileged === 'function') {
    protocol.registerSchemesAsPrivileged([
      {
        scheme: 'mujica-asset',
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          corsEnabled: true,
          bypassCSP: false,
        },
      },
    ]);
  }

  // Verify packaging execution level remains strictly asInvoker
  try { runtime.timelineTool.assertAsInvoker(pkg.build || {}); } catch (err) { console.error('[main] privilege guard:', err.message); }

  const cli = parseCliFlags(process.argv);
  const isCaptureMode = Boolean(cli.captureUi || cli.captureHud);

  // Portable userdata directory
  const userdataDir = app.isPackaged
    ? path.join(path.dirname(process.execPath), 'userdata')
    : path.join(__dirname, '..', 'userdata');
  const assetDirs = resolveAssetDirs(app.isPackaged);
  const overlayAssetDirs = io.resolveOverlayAssetDirs(userdataDir);
  const store = io.createUserdataStore(userdataDir);

  // Read-only SQLite client DB (prefers userdata/akmujica_client.db if hot-replaced)
  let clientDb = openClientDb({ userdataDir });

  function reloadClientDb() {
    const prev = clientDb;
    const next = openClientDb({ userdataDir });
    clientDb = next;
    try { if (prev && prev !== next) prev.close(); } catch (_) { /* ignore */ }
    cachedProbes.clear();
    cachedHydratedSource = null;
    cachedHydratedPb = null;
    return clientDb;
  }

  // Load persisted custom presets into sim/presets registry
  const savedPresetsMap = store.readJson('presets.json', {}) || {};
  for (const card of Object.values(savedPresetsMap)) {
    try { sim.presets.registerPreset(card); } catch (_) { /* skip invalid legacy override */ }
  }

  // Runtime state
  let mainWindow = null;
  let hudHandle = null;
  let baseHudPauseNodes = [];
  let liveHudPauseNodes = [];
  let activePlaybook = null;
  let lastSimResult = null;
  let cachedProbes = new Map();
  let isShuttingDown = false;

  const settings = store.readSettings({
    adbPath: null,
    selectedSerial: null,
    autoPauseArmed: false,
    pauseLeadFrames: 1,
  });

  const rulerSidecar = new runtime.CostRulerSidecar({
    configDir: path.join(userdataDir, 'cost_ruler'),
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    devRoot: path.join(__dirname, '..'),
  });
  const rulerClient = new runtime.CostRulerClient({ autoReconnect: true });
  const windupRecorder = new runtime.WindupRecorder({
    client: rulerClient,
    charId: 'char_1042_phatm2',
    skillId: 'skchr_phatm2_2',
    label: '酒神 2技',
    baselineAspd: 100,
  });
  const mumuCtrl = new runtime.MumuAutoPauseController({
    adbPath: settings.adbPath || undefined,
    armed: Boolean(settings.autoPauseArmed),
    pauseLeadFrames: Number.isFinite(Number(settings.pauseLeadFrames)) ? Number(settings.pauseLeadFrames) : 1,
  });

  // -------------------------------------------------------------------------
  // Persistence helpers
  // -------------------------------------------------------------------------
  function getAllPresetsFull() {
    return sim.presets.listPresets().map((summary) => {
      const full = sim.presets.clonePreset(summary.presetId);
      return Object.assign({}, full, { skillIndices: summary.skillIndices });
    });
  }

  function loadCustomStagesMap() {
    return store.readJson('custom_stages.json', {}) || {};
  }

  function saveCustomStagesMap(map) {
    store.writeJson('custom_stages.json', map);
  }

  function loadCustomOperatorsMap() {
    return store.readJson('custom_operators.json', {}) || {};
  }

  function saveCustomOperatorsMap(map) {
    store.writeJson('custom_operators.json', map);
  }

  function loadCustomEnemiesMap() {
    return store.readJson('custom_enemies.json', {}) || {};
  }

  function saveCustomEnemiesMap(map) {
    store.writeJson('custom_enemies.json', map);
  }

  function loadCustomPrimitivesMap() {
    return store.readJson('custom_primitives.json', {}) || {};
  }

  function saveCustomPrimitivesMap(map) {
    store.writeJson('custom_primitives.json', map);
  }

  function loadCustomEnemyTagsMap() {
    return store.readJson('custom_enemy_tags.json', {}) || {};
  }

  function saveCustomEnemyTagsMap(map) {
    store.writeJson('custom_enemy_tags.json', map);
  }

  function loadProposalsList() {
    const arr = store.readJson('proposals.json', []);
    return Array.isArray(arr) ? arr : [];
  }

  function saveProposalsList(list) {
    store.writeJson('proposals.json', Array.isArray(list) ? list.slice(0, 50) : []);
  }

  function getMergedOperatorPrimitives(charId) {
    const dbList = clientDb.getOperatorPrimitives(charId);
    const ovMap = loadCustomPrimitivesMap();
    return io.mergeOperatorPrimitives(dbList, ovMap[charId]);
  }

  function getSimOverlayOpts() {
    const customOps = loadCustomOperatorsMap();
    const customEnemies = loadCustomEnemiesMap();
    const customPrims = loadCustomPrimitivesMap();
    const hasOps = Object.keys(customOps).length > 0;
    const hasEnemies = Object.keys(customEnemies).length > 0;
    const hasPrims = Object.keys(customPrims).length > 0;
    const opts = {};
    if (hasOps || Object.keys(store.readJson('presets.json', {}) || {}).length > 0) {
      opts.resolveOperatorStats = (charId, build) => io.resolveOperatorStatsWithOverlay(
        charId,
        build,
        clientDb,
        customOps,
        (id) => sim.presets.getPreset(id)
      );
    }
    if (hasEnemies) {
      opts.getEnemy = (enemyId) => io.resolveEnemyWithOverlay(enemyId, clientDb, customEnemies);
    }
    if (hasPrims) {
      opts.getOperatorPrimitives = (charId) => getMergedOperatorPrimitives(charId);
    }
    return opts;
  }

  function simulatePlaybookWithOverlays(playbook, opts = {}) {
    return clientDb.simulateWithDb(playbook, Object.assign({}, getSimOverlayOpts(), opts || {}));
  }

  function loadCustomCrisisStore() {
    return store.readJson('custom_crisis_runes.json', { seasons: [], runeTrees: [], manualRunes: [] })
      || { seasons: [], runeTrees: [], manualRunes: [] };
  }

  function saveCustomCrisisStore(data) {
    store.writeJson('custom_crisis_runes.json', data);
  }

  function loadWindupFrames() {
    const arr = store.readJson('windup_frames.json', []);
    return Array.isArray(arr) ? arr : [];
  }

  function saveWindupRecord(rec) {
    const updated = runtime.costRuler.upsertWindupRecord({ windupFrames: loadWindupFrames() }, rec);
    store.writeJson('windup_frames.json', updated.windupFrames);
    return updated.windupFrames;
  }

  function loadAccountsList() {
    const data = store.readAccounts({ accounts: [] });
    return Array.isArray(data && data.accounts) ? data.accounts : [];
  }

  function saveAccountsList(accounts) {
    store.writeAccounts({ accounts, updatedAt: new Date().toISOString() });
    return accounts;
  }

  function mergeAndSaveAccounts(incomingAccounts) {
    const existing = loadAccountsList();
    const byId = new Map(existing.map((a) => [a.accountId, a]));
    for (const a of (incomingAccounts || [])) {
      if (a && a.accountId) byId.set(a.accountId, a);
    }
    return saveAccountsList([...byId.values()]);
  }

  function ensureActivePlaybook() {
    if (!activePlaybook) {
      activePlaybook = clientDb.buildDefaultDemoPlaybook();
    }
    return activePlaybook;
  }

  // Sandbox bridge wired to live activePlaybook (DB-hydrated), full 473-op catalog & userdata account pool
  const sandboxProposals = loadProposalsList();
  let cachedHydratedSource = null;
  let cachedHydratedPb = null;
  const sandboxContext = {
    get playbook() {
      const pb = ensureActivePlaybook();
      if (pb !== cachedHydratedSource) {
        cachedHydratedSource = pb;
        cachedHydratedPb = clientDb.hydratePlaybookForSim(pb, getSimOverlayOpts());
      }
      return cachedHydratedPb;
    },
    get accountPool() { return { accounts: loadAccountsList() }; },
    clientDb,
    rosterModule: roster,
    getCustomOperators: loadCustomOperatorsMap,
    getCustomPrimitives: loadCustomPrimitivesMap,
    getOperatorPrimitives: getMergedOperatorPrimitives,
    simulatePlaybook: (pb, simOpts) => simulatePlaybookWithOverlays(pb, simOpts),
    proposals: sandboxProposals,
    onProposal: (proposal) => {
      const next = loadProposalsList().filter((p) => p && p.proposalId !== proposal.proposalId);
      next.unshift(proposal);
      saveProposalsList(next);
    },
  };
  const sandboxBridge = sim.createTacticalSandboxBridge(sandboxContext);

  function buildRuntimeStatus() {
    const costRulerRes = runtime.resolveCostRulerSidecar({
      resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
      devRoot: path.join(__dirname, '..'),
    });
    const tlToolRes = runtime.resolveTimelineTool({
      resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
      devRoot: path.join(__dirname, '..'),
    });
    return {
      ruler: {
        running: rulerSidecar.mode !== 'stopped' || rulerClient.state === 'mock',
        mode: rulerSidecar.mode,
        wsConnected: rulerClient.connected,
        state: rulerClient.state,
        url: rulerClient.url,
        lastTick: rulerClient.lastTick,
        mockMode: rulerClient.state === 'mock',
      },
      adb: {
        adbPath: mumuCtrl.adbPath || settings.adbPath || null,
        selectedSerial: mumuCtrl.serial || null,
        instances: mumuCtrl.instances || [],
        sessionOpen: Boolean(mumuCtrl.session && mumuCtrl.session.isAlive),
        armed: Boolean(mumuCtrl.scheduler && mumuCtrl.scheduler.armed),
        leadFrames: mumuCtrl.scheduler ? mumuCtrl.scheduler.pauseLeadFrames : 1,
      },
      hud: {
        open: Boolean(hudHandle && hudHandle.window && !hudHandle.window.isDestroyed()),
      },
      sidecars: {
        costRulerOk: Boolean(costRulerRes.ok),
        costRulerPath: costRulerRes.exePath || null,
        costRulerMissingAssets: costRulerRes.missingAssets || [],
        timelineToolOk: Boolean(tlToolRes.ok),
        timelineToolPath: tlToolRes.exePath || null,
      },
      windupFrames: loadWindupFrames(),
    };
  }

  function broadcastRuntimeStatus() {
    const status = buildRuntimeStatus();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('runtime:status', status);
    }
    if (hudHandle && hudHandle.window && !hudHandle.window.isDestroyed()) {
      hudHandle.sendState({
        ws: { connected: status.ruler.wsConnected, url: status.ruler.url },
        adb: {
          connected: status.adb.sessionOpen,
          serial: status.adb.selectedSerial,
          instances: status.adb.instances,
        },
        autoPauseArmed: status.adb.armed,
        pauseLeadFrames: status.adb.leadFrames,
      });
    }
    return status;
  }

  // Forward live ticks from CostRulerClient -> AutoPauseScheduler + HUD + mainWindow
  rulerClient.on('tick', (tick) => {
    if (tick && Number.isFinite(tick.frame)) {
      const pauseEvents = mumuCtrl.onFrame(tick.frame);
      if (hudHandle && hudHandle.window && !hudHandle.window.isDestroyed()) {
        hudHandle.sendTick(tick);
        for (const pe of pauseEvents) {
          if (pe.type === 'trigger' || pe.type === 'debounced') {
            hudHandle.sendPauseFired({
              nodeId: pe.node && pe.node.id,
              frame: pe.frame,
              kind: pe.type === 'trigger' ? 'fired' : 'debounced',
            });
          }
        }
      }
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('runtime:tick', tick);
    }
  });
  rulerClient.on('open', () => broadcastRuntimeStatus());
  rulerClient.on('close', () => broadcastRuntimeStatus());
  rulerSidecar.on('started', () => broadcastRuntimeStatus());
  rulerSidecar.on('external', () => broadcastRuntimeStatus());
  rulerSidecar.on('exit', () => broadcastRuntimeStatus());
  mumuCtrl.on('instances', (list) => {
    if (hudHandle && hudHandle.window && !hudHandle.window.isDestroyed()) hudHandle.sendInstances(list);
    broadcastRuntimeStatus();
  });
  mumuCtrl.on('selected', () => broadcastRuntimeStatus());
  mumuCtrl.on('trigger', () => broadcastRuntimeStatus());

  // -------------------------------------------------------------------------
  // Universal 3-Channel Import Engine (Drop / File Dialog / Direct Paste)
  // -------------------------------------------------------------------------
  function processUniversalImport({ kind, fileName, text, base64, filePath } = {}) {
    const warnings = [];
    const nameHint = String(fileName || (filePath ? path.basename(filePath) : '') || '').trim();
    const nativeSourcePath = filePath ? path.resolve(io.toNativePath(filePath)) : null;

    // 0. Base SQLite client DB hot-replacement (`akmujica_client.db` / `.db`)
    const looksLikeDbName = /\.(?:db|sqlite|sqlite3)$/i.test(nameHint) || kind === 'client_db';
    if (looksLikeDbName || (nativeSourcePath && !text && !base64)) {
      let candidatePath = nativeSourcePath;
      let tempFile = null;
      try {
        if (!candidatePath) {
          const buf = base64 ? Buffer.from(base64, 'base64') : Buffer.from(String(text || ''), 'latin1');
          if (!io.isSqliteBuffer(buf)) {
            if (looksLikeDbName) {
              return { ok: false, detectedType: 'client_db', summary: '不是有效的 SQLite 3 底座库文件', data: null, warnings: [] };
            }
          } else {
            tempFile = path.join(userdataDir, `.incoming_db_${Date.now()}.tmp`);
            fs.mkdirSync(userdataDir, { recursive: true });
            fs.writeFileSync(tempFile, buf);
            candidatePath = tempFile;
          }
        }
        if (candidatePath) {
          const fd = fs.openSync(candidatePath, 'r');
          const hdr = Buffer.alloc(16);
          fs.readSync(fd, hdr, 0, 16, 0);
          fs.closeSync(fd);
          if (io.isSqliteBuffer(hdr) || looksLikeDbName) {
            const check = io.validateClientDbFile(candidatePath);
            if (!check.ok) {
              return { ok: false, detectedType: 'client_db', summary: check.error, data: null, warnings: [] };
            }
            const targetDb = path.join(userdataDir, 'akmujica_client.db');
            // Release old read-only file handle before atomic swap on Windows
            const wasSame = path.resolve(clientDb.dbPath) === path.resolve(targetDb);
            if (wasSame) {
              try { clientDb.close(); } catch (_) { /* ignore */ }
            }
            try {
              const rawDbBytes = fs.readFileSync(candidatePath);
              io.writeFileAtomic(targetDb, rawDbBytes, { backup: true });
              reloadClientDb();
            } catch (swapErr) {
              if (wasSame) reloadClientDb();
              throw swapErr;
            }
            return {
              ok: true,
              detectedType: 'client_db',
              summary: `已热替换离线底座库 v${check.dbVersion}（${check.counts.operators} 干员 · ${check.counts.enemies} 敌人 · ${check.counts.stages} 关卡）`,
              data: check,
              warnings: [],
            };
          }
        }
      } finally {
        if (tempFile) { try { fs.unlinkSync(tempFile); } catch (_) { /* ignore */ } }
      }
    }

    const rawBuf = nativeSourcePath && !base64 && !text
      ? fs.readFileSync(nativeSourcePath)
      : (base64 ? Buffer.from(base64, 'base64') : Buffer.from(String(text || ''), 'utf8'));

    // Also detect SQLite magic header when dropped via base64 under arbitrary filename
    if (io.isSqliteBuffer(rawBuf)) {
      return processUniversalImport({ kind: 'client_db', fileName: nameHint || 'akmujica_client.db', base64: rawBuf.toString('base64') });
    }

    // 1. Gzipped .akpack check
    if (io.isGzip(rawBuf) || /\.akpack$/i.test(nameHint) || kind === 'akpack') {
      const { pack, warnings: packWarnings } = io.parseAkpack(rawBuf, { withReport: true });
      const packName = io.sanitizeFileName((nameHint || `pack_${Date.now()}`).replace(/\.akpack$/i, ''));
      store.writeAkpack(packName, rawBuf);

      // 1a. Incremental enemies FIRST so imported stages immediately enrich against them
      let enemiesCount = 0;
      const customEnemies = loadCustomEnemiesMap();
      if (pack.enemies && (Array.isArray(pack.enemies) ? pack.enemies.length : Object.keys(pack.enemies).length)) {
        const parsedEn = io.parseEnemyDatabaseSlice(pack.enemies, 'akpack');
        for (const en of parsedEn.enemies) {
          customEnemies[en.enemyId] = en;
          enemiesCount += 1;
        }
        if (enemiesCount > 0) saveCustomEnemiesMap(customEnemies);
        if (parsedEn.warnings.length) warnings.push(...parsedEn.warnings);
      }

      // 1b. Hot-updated full operators (`customOperators`)
      let customOpsCount = 0;
      const customOps = loadCustomOperatorsMap();
      const rawCustomOps = Array.isArray(pack.customOperators)
        ? pack.customOperators
        : (pack.customOperators && typeof pack.customOperators === 'object' ? Object.values(pack.customOperators) : []);
      for (const rawOp of rawCustomOps) {
        const norm = io.normalizeCustomOperatorRecord(rawOp, 'akpack');
        if (norm) {
          customOps[norm.charId] = norm;
          customOpsCount += 1;
        } else {
          warnings.push({ code: 'OPERATOR_SKIPPED', message: '跳过无效的 customOperators 条目' });
        }
      }
      if (customOpsCount > 0) saveCustomOperatorsMap(customOps);

      // 1b2. Hot-updated bilingual operator primitives & enemy mechanic tags
      let customPrimsCount = 0;
      if (pack.operatorPrimitives != null) {
        const primMap = loadCustomPrimitivesMap();
        const rawPrims = Array.isArray(pack.operatorPrimitives)
          ? pack.operatorPrimitives
          : Object.values(pack.operatorPrimitives).flat();
        const grouped = new Map();
        for (const pr of rawPrims) {
          const norm = io.normalizeOperatorPrimitiveOverride(pr);
          if (!norm) continue;
          if (!grouped.has(norm.charId)) grouped.set(norm.charId, []);
          grouped.get(norm.charId).push(norm);
          customPrimsCount += 1;
        }
        for (const [cid, list] of grouped.entries()) {
          primMap[cid] = { updatedAt: new Date().toISOString(), primitives: list };
        }
        if (customPrimsCount > 0) saveCustomPrimitivesMap(primMap);
      }
      let customEnemyTagsCount = 0;
      if (pack.enemyMechanicTags != null) {
        const tagMap = loadCustomEnemyTagsMap();
        const rawTags = Array.isArray(pack.enemyMechanicTags)
          ? pack.enemyMechanicTags
          : Object.values(pack.enemyMechanicTags);
        for (const et of rawTags) {
          const norm = io.normalizeEnemyMechanicTagRecord(et);
          if (!norm) continue;
          tagMap[norm.enemyId] = norm;
          customEnemyTagsCount += 1;
        }
        if (customEnemyTagsCount > 0) saveCustomEnemyTagsMap(tagMap);
      }

      // 1c. Stages (enriched with overlay enemies)
      const customStages = loadCustomStagesMap();
      for (const st of (pack.stages || [])) {
        const baseBundle = st.stage ? st : normalizeCustomStageToBundle(st, 'akpack');
        const enriched = io.enrichStageBundleWithOverlayEnemies(baseBundle, clientDb, customEnemies);
        customStages[enriched.stage.stageId] = enriched;
      }
      if ((pack.stages || []).length) saveCustomStagesMap(customStages);

      // 1d. Crisis rune trees
      if ((pack.crisisRuneTrees || []).length) {
        const cc = loadCustomCrisisStore();
        for (const tree of pack.crisisRuneTrees) {
          const idx = cc.runeTrees.findIndex((t) => t.stageId === tree.stageId && t.seasonId === tree.seasonId);
          if (idx >= 0) cc.runeTrees[idx] = tree; else cc.runeTrees.push(tree);
        }
        saveCustomCrisisStore(cc);
      }

      // 1e. Operator preset cards
      const presetsList = Array.isArray(pack.operatorPresets)
        ? pack.operatorPresets
        : (pack.operatorPresets && typeof pack.operatorPresets === 'object' ? Object.values(pack.operatorPresets) : []);
      if (presetsList.length) {
        const saved = store.readJson('presets.json', {}) || {};
        for (const card of presetsList) {
          try {
            sim.presets.registerPreset(card);
            saved[card.presetId] = card;
          } catch (e) { warnings.push({ code: 'PRESET_SKIPPED', message: e.message }); }
        }
        store.writeJson('presets.json', saved);
      }

      // 1f. Offline `.webp` icon assets -> userdata/assets/{avatars,skills,enemies}/
      let assetReport = { written: { avatars: 0, skills: 0, enemies: 0 }, totalFiles: 0, totalBytes: 0, errors: [] };
      if (pack.assets && typeof pack.assets === 'object') {
        assetReport = io.unpackAkpackAssets(pack.assets, userdataDir);
        if (assetReport.errors.length) warnings.push(...assetReport.errors);
      }

      // 1g. Windup frames & playbooks
      for (const wf of (pack.windupFrames || [])) {
        saveWindupRecord(wf);
      }

      const pbList = Array.isArray(pack.playbooks)
        ? pack.playbooks
        : (pack.playbooks && typeof pack.playbooks === 'object' ? Object.values(pack.playbooks) : []);
      for (const pb of pbList) {
        if (pb && (pb.id || pb.name)) {
          const pbId = io.sanitizeFileName(pb.id || pb.name);
          store.writePlaybook(pbId, Object.assign({}, pb, { id: pbId }));
        }
      }

      cachedProbes.clear();
      cachedHydratedSource = null;
      cachedHydratedPb = null;

      const summaryParts = [];
      if (customOpsCount) summaryParts.push(`${customOpsCount} 干员`);
      if (enemiesCount) summaryParts.push(`${enemiesCount} 敌人`);
      if ((pack.stages || []).length) summaryParts.push(`${(pack.stages || []).length} 关卡`);
      if ((pack.crisisRuneTrees || []).length) summaryParts.push(`${(pack.crisisRuneTrees || []).length} 词条树`);
      if (presetsList.length) summaryParts.push(`${presetsList.length} 预设`);
      if (assetReport.totalFiles) summaryParts.push(`${assetReport.totalFiles} 图标`);
      if ((pack.windupFrames || []).length) summaryParts.push(`${(pack.windupFrames || []).length} 抬手帧`);
      if (pbList.length) summaryParts.push(`${pbList.length} 轴`);

      return {
        ok: true,
        detectedType: 'akpack',
        summary: `已导入 .akpack「${packName}」：${summaryParts.join(' · ') || '空包'}`,
        data: Object.assign({}, pack, { _importStats: { customOpsCount, enemiesCount, assetsWritten: assetReport.written } }),
        warnings: warnings.concat(packWarnings || []),
      };
    }

    const decodedText = rawBuf.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!decodedText) {
      return { ok: false, detectedType: 'empty', summary: '导入内容为空', data: null, warnings: [] };
    }

    // Try JSON formats first
    let parsedJson = null;
    if (decodedText.startsWith('{') || decodedText.startsWith('[')) {
      try { parsedJson = JSON.parse(decodedText); } catch (_) { parsedJson = null; }
    }

    if (parsedJson !== null) {
      // 2. Plain JSON .akpack
      if (parsedJson && typeof parsedJson === 'object' && parsedJson.format === io.AKPACK_FORMAT) {
        return processUniversalImport({ kind: 'akpack', fileName: nameHint || 'imported.akpack', text: decodedText });
      }

      // 3. .arkpart.json
      if (parsedJson && typeof parsedJson === 'object' && parsedJson.format === io.ARKPART_FORMAT) {
        const res = io.fromArkpart(parsedJson);
        return {
          ok: true,
          detectedType: 'arkpart',
          summary: `已解析 .arkpart.json (${res.section})：${res.nodes.length} 个时间轴节点`,
          data: res,
          warnings: io.checkAdjacentPauses(res.nodes),
        };
      }

      // 4. TimelineTool dual-track JSON
      if (parsedJson && typeof parsedJson === 'object' && (parsedJson.format === io.TIMELINE_TOOL_FORMAT || Array.isArray(parsedJson.tracks))) {
        const nodes = io.fromTimelineToolJson(parsedJson);
        return {
          ok: true,
          detectedType: 'timelinetool',
          summary: `已解析 TimelineTool JSON：${nodes.length} 个节点（含 ${nodes.filter((n) => n.autoPause).length} 个自动暂停点）`,
          data: { nodes, raw: parsedJson },
          warnings: io.checkAdjacentPauses(nodes),
        };
      }

      // 5. Raw level_*.json (enrich enemies prioritizing userdata/custom_enemies.json > clientDb)
      if (parsedJson && typeof parsedJson === 'object' && parsedJson.mapData && (parsedJson.waves || parsedJson.routes || parsedJson.enemyDbRefs)) {
        const baseId = nameHint ? nameHint.replace(/\.json$/i, '') : undefined;
        const parsedLevel = io.parseLevelJson(parsedJson, { levelId: baseId });
        const customEnemies = loadCustomEnemiesMap();
        const bundle = io.enrichStageBundleWithOverlayEnemies(
          normalizeCustomStageToBundle(parsedLevel, 'imported_level'),
          clientDb,
          customEnemies
        );
        const customStages = loadCustomStagesMap();
        customStages[bundle.stage.stageId] = bundle;
        saveCustomStagesMap(customStages);
        return {
          ok: true,
          detectedType: 'level_json',
          summary: `已导入关卡 ${bundle.stage.stageId}（${bundle.mapData.width}×${bundle.mapData.height}，${bundle.routes.length} 路线，${bundle.waves.length} 波次，${bundle.enemies.length} 敌人，移速×${bundle.moveMultiplier}）`,
          data: bundle,
          warnings: parsedLevel.warnings || [],
        };
      }

      // 5b. Incremental enemy_database.json slice
      if (io.isEnemyDatabaseSlice(parsedJson)) {
        const parsedEn = io.parseEnemyDatabaseSlice(parsedJson, 'imported_enemies');
        const customEnemies = loadCustomEnemiesMap();
        for (const en of parsedEn.enemies) {
          customEnemies[en.enemyId] = en;
        }
        saveCustomEnemiesMap(customEnemies);
        cachedProbes.clear();
        cachedHydratedSource = null;
        cachedHydratedPb = null;
        return {
          ok: true,
          detectedType: 'enemy_database',
          summary: `已导入 ${parsedEn.enemies.length} 个热更新敌人（当前热更池共 ${Object.keys(customEnemies).length} 个）`,
          data: { enemies: parsedEn.enemies },
          warnings: parsedEn.warnings || [],
        };
      }

      // 6. crisis_v2_table.json
      if (parsedJson && typeof parsedJson === 'object' && (
        parsedJson.seasonInfoDataMap || parsedJson.seasonInfoMap || parsedJson.mapDetailDataMap
        || parsedJson.runeTreeMap || parsedJson.runeDataMap || parsedJson.runeTrees
      )) {
        const parsedCrisis = io.parseCrisisV2Table(parsedJson);
        const cc = loadCustomCrisisStore();
        for (const s of parsedCrisis.seasons) {
          const idx = cc.seasons.findIndex((x) => x.seasonId === s.seasonId);
          if (idx >= 0) cc.seasons[idx] = s; else cc.seasons.push(s);
        }
        for (const t of parsedCrisis.runeTrees) {
          const idx = cc.runeTrees.findIndex((x) => x.stageId === t.stageId && x.seasonId === t.seasonId);
          if (idx >= 0) cc.runeTrees[idx] = t; else cc.runeTrees.push(t);
        }
        saveCustomCrisisStore(cc);
        const totalRunes = parsedCrisis.runeTrees.reduce((n, t) => n + (t.runes ? t.runes.length : 0), 0);
        return {
          ok: true,
          detectedType: 'crisis_v2_table',
          summary: `已导入危机词条表：${parsedCrisis.seasons.length} 赛季 · ${parsedCrisis.runeTrees.length} 词条树 · ${totalRunes} 词条`,
          data: parsedCrisis,
          warnings: parsedCrisis.warnings || [],
        };
      }

      // 7. Skland / MAA account JSON (single or batch)
      if (roster.isAccountCollection(parsedJson) || roster.detectFormat(parsedJson)) {
        const customOps = loadCustomOperatorsMap();
        const presetCards = getAllPresetsFull();
        const imported = roster.importAccounts(parsedJson, {
          names: nameHint ? [nameHint.replace(/\.json$/i, '')] : undefined,
          aliasResolver: (name) => io.resolveAliasWithOverlay(name, clientDb, customOps, presetCards),
        });
        const all = mergeAndSaveAccounts(imported.accounts);
        return {
          ok: true,
          detectedType: 'accounts',
          summary: `已导入 ${imported.accounts.length} 个账号（森空岛 ${imported.stats.byFormat.skland || 0} / MAA ${imported.stats.byFormat.maa || 0}），当前池共 ${all.length} 号`,
          data: { imported: imported.accounts, accounts: all, stats: imported.stats },
          warnings: imported.errors || [],
        };
      }

      // 8. Standalone Mujica playbook JSON
      if (parsedJson && typeof parsedJson === 'object' && Array.isArray(parsedJson.operators) && Array.isArray(parsedJson.actions)) {
        const pbId = io.sanitizeFileName(parsedJson.id || (nameHint ? nameHint.replace(/\.json$/i, '') : `pb_${Date.now()}`));
        const saved = Object.assign({}, parsedJson, { id: pbId });
        store.writePlaybook(pbId, saved);
        activePlaybook = saved;
        return {
          ok: true,
          detectedType: 'playbook',
          summary: `已导入战术轴「${saved.name || pbId}」（${saved.operators.length} 干员 · ${saved.actions.length} 意图动作）`,
          data: saved,
          warnings: [],
        };
      }

      // 9. Emergency manual rune JSON
      if (parsedJson && typeof parsedJson === 'object' && parsedJson.key && parsedJson.score !== undefined) {
        const manualRune = io.createManualRuneSpec(parsedJson);
        const cc = loadCustomCrisisStore();
        cc.manualRunes.push(manualRune);
        saveCustomCrisisStore(cc);
        return {
          ok: true,
          detectedType: 'manual_rune',
          summary: `已录入应急手工词条「${manualRune.key}」(${manualRune.score}分)`,
          data: manualRune,
          warnings: [],
        };
      }
    }

    // 10. CSV / TSV timeline
    try {
      const nodes = io.fromCsv(decodedText);
      if (nodes.length > 0) {
        return {
          ok: true,
          detectedType: 'csv',
          summary: `已解析 CSV/TSV 时间轴：${nodes.length} 个节点`,
          data: { nodes },
          warnings: io.checkAdjacentPauses(nodes),
        };
      }
    } catch (_) { /* fall through */ }

    return {
      ok: false,
      detectedType: 'unknown',
      summary: '无法识别导入格式：支持 .akpack / .db 底座库 / level_*.json / enemy_database.json / crisis_v2_table.json / 森空岛或MAA账号 JSON / TimelineTool JSON / .arkpart.json / CSV',
      data: null,
      warnings: [],
    };
  }

  // -------------------------------------------------------------------------
  // HUD Lifecycle & Event Wiring
  // -------------------------------------------------------------------------
  function openOrUpdateHud({
    playbook,
    simResult,
    accountLabel,
    capturePath,
    captureDelayMs,
    mode,
    initialMode,
    mapData,
    mapMini: explicitMapMini,
    forbiddenTiles,
  } = {}) {
    const pb = playbook || ensureActivePlaybook();
    const res = simResult || lastSimResult || simulatePlaybookWithOverlays(pb);
    const { reminderNodes, pauseNodes } = buildHudNodesFromSim(pb, res, { clientDb });

    // Resolve stage mini-map + rune-derived forbiddenTiles for HUD Mini-Map Tile Locator
    let mapMini = explicitMapMini || null;
    if (!mapMini) {
      const stageId = pb.stageId || (pb.stage && pb.stage.stageId);
      const customStages = loadCustomStagesMap();
      const stageBundle = (stageId && (customStages[stageId] || clientDb.getStageBundle(stageId))) || null;
      mapMini = buildHudMapMini(pb, stageBundle, mapData || null, forbiddenTiles || null);
    }

    const rawMode = String(mode || initialMode || '').trim().toLowerCase();
    const resolvedMode = VALID_HUD_MODES.has(rawMode) ? rawMode : undefined;

    // Sync pause nodes into MuMu 12 auto-pause scheduler
    const pauseWarnings = mumuCtrl.setNodes(pauseNodes);
    baseHudPauseNodes = pauseNodes.map((n) => Object.assign({}, n));
    liveHudPauseNodes = pauseNodes.map((n) => Object.assign({}, n));

    const status = buildRuntimeStatus();
    const titleParts = [pb.name || pb.id || 'Mujica 战术轴'];
    if (accountLabel) titleParts.push(accountLabel);

    const hudState = {
      title: titleParts.join(' · '),
      fps: 30,
      preAlertFrames: 45,
      pauseLeadFrames: status.adb.leadFrames,
      ws: { connected: status.ruler.wsConnected, url: status.ruler.url },
      adb: {
        connected: status.adb.sessionOpen,
        serial: status.adb.selectedSerial,
        instances: status.adb.instances,
      },
      autoPauseArmed: status.adb.armed,
      reminderNodes,
      pauseNodes,
      mapMini,
      recorder: windupRecorder.snapshot(),
      frame: status.ruler.lastTick && Number.isFinite(status.ruler.lastTick.frame)
        ? status.ruler.lastTick.frame
        : (reminderNodes[0] ? Math.max(0, reminderNodes[0].frame - 30) : 0),
      cost: status.ruler.lastTick && status.ruler.lastTick.cost != null
        ? status.ruler.lastTick.cost
        : (pb.stage && pb.stage.options ? pb.stage.options.initialCost : 10),
    };
    if (resolvedMode) hudState.mode = resolvedMode;

    if (hudHandle && hudHandle.window && !hudHandle.window.isDestroyed()) {
      hudHandle.sendState(hudState);
      return { ok: true, reopened: false, reminderCount: reminderNodes.length, pauseCount: pauseNodes.length, warnings: pauseWarnings };
    }

    const createMode = resolvedMode || 'spotlight';
    hudState.mode = createMode;
    hudHandle = createHudWindow({
      parentWindow: mainWindow,
      boundsFile: isCaptureMode ? null : path.join(userdataDir, 'hud_bounds.json'),
      initialState: hudState,
      initialMode: createMode,
      capturePath: capturePath !== undefined ? capturePath : null,
      captureDelayMs: captureDelayMs || 1200,
      onClosed: () => {
        hudHandle = null;
        broadcastRuntimeStatus();
      },
      onHudEvent: async (evt) => {
        switch (evt.type) {
          case 'set-auto-pause-armed':
            mumuCtrl.arm(Boolean(evt.payload));
            store.updateSettings({ autoPauseArmed: Boolean(evt.payload) });
            broadcastRuntimeStatus();
            return { armed: mumuCtrl.scheduler.armed };
          case 'select-instance':
            if (evt.payload) {
              await mumuCtrl.selectInstance(String(evt.payload));
              store.updateSettings({ selectedSerial: String(evt.payload) });
              broadcastRuntimeStatus();
            }
            return { serial: mumuCtrl.serial };
          case 'refresh-instances': {
            try { await mumuCtrl.detect(); } catch (_) { /* ignore */ }
            const list = await mumuCtrl.refreshInstances();
            if (!mumuCtrl.serial) {
              const online = list.find((i) => i.status === 'device');
              if (online) {
                try {
                  await mumuCtrl.selectInstance(online.serial);
                  store.updateSettings({ selectedSerial: online.serial });
                } catch (_) { /* ignore */ }
              }
            }
            broadcastRuntimeStatus();
            return { instances: list, serial: mumuCtrl.serial };
          }
          case 'test-pause': {
            const r = mumuCtrl.testPause();
            if (hudHandle) hudHandle.sendPauseFired({ nodeId: null, frame: rulerClient.lastTick ? rulerClient.lastTick.frame : 0, kind: 'fired' });
            return r;
          }
          case 'recorder-mark-trigger': {
            const liveF = rulerClient.lastTick && Number.isFinite(rulerClient.lastTick.frame) ? rulerClient.lastTick.frame : 0;
            const snap = windupRecorder.markTrigger(liveF);
            if (hudHandle) hudHandle.sendRecorder(snap);
            return snap;
          }
          case 'recorder-mark-effect': {
            const liveF = rulerClient.lastTick && Number.isFinite(rulerClient.lastTick.frame) ? rulerClient.lastTick.frame : (windupRecorder.skillTriggerFrame || 0) + 10;
            const rec = windupRecorder.markEffect(liveF);
            const snap = windupRecorder.snapshot();
            if (hudHandle) hudHandle.sendRecorder(snap);
            return { record: rec, snapshot: snap };
          }
          case 'recorder-commit': {
            const rec = windupRecorder.record || windupRecorder.toRecord();
            const list = saveWindupRecord(rec);
            windupRecorder.reset();
            if (hudHandle) hudHandle.sendRecorder(windupRecorder.snapshot());
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('hud:write-back', { kind: 'windup-commit', record: rec, windupFrames: list });
            }
            broadcastRuntimeStatus();
            return { record: rec, windupFrames: list };
          }
          case 'recorder-reset':
            windupRecorder.reset();
            if (hudHandle) hudHandle.sendRecorder(windupRecorder.snapshot());
            return windupRecorder.snapshot();
          case 'write-back-nodes':
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('hud:write-back', { kind: 'write-back-nodes', edits: evt.payload || [] });
            }
            return { forwarded: true };
          case 'nudge-frame': {
            const p = evt.payload || {};
            const delta = Math.round(Number(p.delta) || 0);
            if (delta !== 0 && p.nodeId && liveHudPauseNodes.length) {
              for (const pn of liveHudPauseNodes) {
                if (pn.id === p.nodeId || pn.sourceActionId === p.nodeId) {
                  pn.frame = Math.max(0, Math.round(pn.frame + delta));
                }
              }
              mumuCtrl.setNodes(liveHudPauseNodes);
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('hud:write-back', { kind: 'nudge-frame', payload: p });
            }
            return { forwarded: true, pauseNodesSynced: liveHudPauseNodes.length };
          }
          case 'shift-offset': {
            const p = evt.payload || {};
            if (p.reset) {
              liveHudPauseNodes = baseHudPauseNodes.map((n) => Object.assign({}, n));
            } else {
              const delta = Math.round(Number(p.delta) || 0);
              const fromFrame = Number.isFinite(Number(p.fromFrame)) ? Number(p.fromFrame) : 0;
              if (delta !== 0) {
                for (const pn of liveHudPauseNodes) {
                  if (pn.frame >= fromFrame) {
                    pn.frame = Math.max(0, Math.round(pn.frame + delta));
                  }
                }
              }
            }
            const warnings = mumuCtrl.setNodes(liveHudPauseNodes);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('hud:write-back', { kind: 'shift-offset', payload: p });
            }
            return { ok: true, pauseCount: liveHudPauseNodes.length, warnings };
          }
          default:
            return { ok: true };
        }
      },
    });

    broadcastRuntimeStatus();
    return {
      ok: true,
      reopened: true,
      reminderCount: reminderNodes.length,
      pauseCount: pauseNodes.length,
      warnings: pauseWarnings,
      hud: hudHandle,
    };
  }

  // -------------------------------------------------------------------------
  // IPC Handlers (Locked `window.mujicaStudio` Contract)
  // -------------------------------------------------------------------------
  function registerIpcHandlers() {
    // App & Meta
    ipcMain.handle('app:get-info', () => {
      const meta = clientDb.getClientMeta();
      const tempGuard = io.checkTempDirectoryGuard(process.execPath);
      const customOpsMap = loadCustomOperatorsMap();
      const customEnemiesMap = loadCustomEnemiesMap();
      const customStagesMap = loadCustomStagesMap();
      const mergedOpsCount = io.mergeOperatorsList(clientDb.listOperators({}), customOpsMap, getAllPresetsFull(), {}).length;
      const avatarCount = io.countUniqueWebpFiles(overlayAssetDirs.avatars, assetDirs.avatars);
      const skillIconCount = io.countUniqueWebpFiles(overlayAssetDirs.skills, assetDirs.skills);
      const enemyIconCount = io.countUniqueWebpFiles(overlayAssetDirs.enemies, assetDirs.enemies);
      const udDbPath = path.resolve(path.join(userdataDir, 'akmujica_client.db'));
      return {
        version: pkg.version,
        dbVersion: meta.dbVersion,
        dbPath: clientDb.dbPath,
        dbSource: path.resolve(clientDb.dbPath) === udDbPath ? 'userdata' : 'bundled',
        userdataDir,
        isPackaged: app.isPackaged,
        tempGuard,
        counts: Object.assign({}, meta.counts, {
          operators: mergedOpsCount,
          customOperators: Object.keys(customOpsMap).length,
          customEnemies: Object.keys(customEnemiesMap).length,
          customStages: Object.keys(customStagesMap).length,
        }),
        avatarCount,
        skillIconCount,
        enemyIconCount,
        iconCounts: {
          avatars: avatarCount,
          skills: skillIconCount,
          enemies: enemyIconCount,
        },
        prtsLicense: meta.prtsLicense,
      };
    });

    ipcMain.handle('app:open-external', async (_ev, rawUrl) => {
      const safe = isAllowedExternalUrl(rawUrl);
      if (!safe) return { ok: false, error: '仅允许打开 PRTS.Map (map.ark-nights.com) 或 PRTS Wiki (prts.wiki) 链接' };
      await shell.openExternal(safe);
      return { ok: true, url: safe };
    });

    // DB Queries & Presets (with userdata hot-update overlay!)
    ipcMain.handle('db:search-entities', (_ev, query, opts) => io.searchEntitiesWithOverlay(query, opts, {
      clientDb,
      customOpsMap: loadCustomOperatorsMap(),
      presetCards: getAllPresetsFull(),
      customEnemiesMap: loadCustomEnemiesMap(),
      customStagesMap: loadCustomStagesMap(),
    }));
    ipcMain.handle('db:list-operators', (_ev, filter) => io.mergeOperatorsList(
      clientDb.listOperators({}),
      loadCustomOperatorsMap(),
      getAllPresetsFull(),
      filter
    ));
    ipcMain.handle('db:get-operator-bundle', (_ev, charId) => {
      const b = io.resolveOperatorBundleWithOverlay(
        charId,
        clientDb,
        loadCustomOperatorsMap(),
        (id) => sim.presets.clonePreset(id)
      );
      if (b) {
        b.primitives = getMergedOperatorPrimitives(b.charId || charId);
      }
      return b;
    });
    ipcMain.handle('db:get-enemy', (_ev, enemyId) => {
      const e = io.resolveEnemyWithOverlay(enemyId, clientDb, loadCustomEnemiesMap());
      if (e) {
        const ovTag = loadCustomEnemyTagsMap()[e.enemyId || enemyId];
        if (ovTag) e.mechanicTags = ovTag;
      }
      return e;
    });

    // Bilingual Simulation Primitives & AI Verified Proposals
    ipcMain.handle('primitives:list-catalog', () => sim.primitiveCatalog.listPrimitiveSpecs());
    ipcMain.handle('primitives:get', (_ev, charId) => ({
      charId,
      primitives: getMergedOperatorPrimitives(charId),
    }));
    ipcMain.handle('primitives:save-override', (_ev, payload) => {
      const p = payload || {};
      const charId = String(p.charId || '').trim();
      if (!charId) throw new Error('缺少 charId');
      const incoming = Array.isArray(p.primitives) ? p.primitives : (p.primitiveEntry ? [p.primitiveEntry] : []);
      const validated = [];
      for (const raw of incoming) {
        const v = sim.primitiveCatalog.validatePrimitiveEffect(raw);
        if (!v.valid) throw new Error(v.errors.join('；'));
        validated.push(io.normalizeOperatorPrimitiveOverride(
          Object.assign({}, v.normalized, {
            charId,
            scope: raw.scope || 'skill',
            scopeId: raw.scopeId || (raw.skillIndex ? `skill_${raw.skillIndex}` : 'custom'),
            skillIndex: Number(raw.skillIndex || 0),
            source: 'verified',
            replaceScope: Boolean(raw.replaceScope),
            tags: Array.isArray(raw.tags) ? raw.tags : (sim.primitiveCatalog.getPrimitiveSpec(v.normalized.primitive)?.gapTags?.slice(0, 3) || []),
          }),
          charId
        ));
      }
      const map = loadCustomPrimitivesMap();
      if (p.mode === 'replace') {
        map[charId] = { updatedAt: new Date().toISOString(), primitives: validated };
      } else {
        const prev = (map[charId] && Array.isArray(map[charId].primitives)) ? map[charId].primitives : [];
        map[charId] = { updatedAt: new Date().toISOString(), primitives: prev.concat(validated) };
      }
      saveCustomPrimitivesMap(map);
      cachedHydratedSource = null;
      return { ok: true, charId, primitives: getMergedOperatorPrimitives(charId) };
    });

    ipcMain.handle('proposals:list', () => loadProposalsList().map((p) => ({
      proposalId: p.proposalId,
      token: p.token,
      rationale: p.rationale,
      submittedAt: p.submittedAt || null,
      totalFrames: p.totalFrames,
      stability: p.stability || null,
      playbookName: (p.playbook && p.playbook.name) || p.proposalId,
    })));
    ipcMain.handle('proposals:adopt', (_ev, proposalId) => {
      const hit = loadProposalsList().find((p) => p && p.proposalId === proposalId);
      if (!hit || !hit.playbook) throw new Error(`未找到待审方案：${proposalId}`);
      activePlaybook = hit.playbook;
      cachedHydratedSource = null;
      const savedId = hit.playbook.id || `adopted_${Date.now().toString(36)}`;
      store.writePlaybook(savedId, hit.playbook);
      return { ok: true, id: savedId, playbook: hit.playbook };
    });

    ipcMain.handle('db:list-stages', () => {
      const dbStages = clientDb.listStages();
      const customMap = loadCustomStagesMap();
      const seen = new Set(dbStages.map((s) => s.stageId));
      const customList = Object.values(customMap)
        .filter((b) => b && b.stage && !seen.has(b.stage.stageId))
        .map((b) => ({
          stageId: b.stage.stageId,
          code: b.stage.code || b.stage.stageId,
          name: b.stage.name || b.stage.nameZh || b.stage.stageId,
          nameZh: b.stage.nameZh || b.stage.name || b.stage.stageId,
          isCrisis: Boolean(b.stage.isCrisis),
          moveMultiplier: Number(b.moveMultiplier || 0.5),
          enemyCount: (b.enemies || []).length,
          runeCount: (b.crisisRunes || []).length,
          hasMap: Boolean(b.mapData && b.mapData.width > 0),
          source: b.stage.source || 'imported',
        }));
      return [...customList, ...dbStages];
    });

    ipcMain.handle('db:get-stage-bundle', (_ev, stageId) => {
      const customMap = loadCustomStagesMap();
      const rawBase = customMap[stageId] || clientDb.getStageBundle(stageId);
      if (!rawBase) return null;
      const base = io.enrichStageBundleWithOverlayEnemies(rawBase, clientDb, loadCustomEnemiesMap());
      // Merge any custom crisis runes / manual runes attached to this stage
      const cc = loadCustomCrisisStore();
      const extraRunes = [];
      for (const tree of (cc.runeTrees || [])) {
        if (tree.stageId === stageId && Array.isArray(tree.runes)) extraRunes.push(...tree.runes);
      }
      for (const mr of (cc.manualRunes || [])) {
        if (!mr.stageId || mr.stageId === stageId) extraRunes.push(mr);
      }
      if (!extraRunes.length) return base;
      const existingIds = new Set((base.crisisRunes || []).map((r) => r.runeId));
      const mergedRunes = (base.crisisRunes || []).concat(extraRunes.filter((r) => !existingIds.has(r.runeId)));
      return Object.assign({}, base, { crisisRunes: mergedRunes });
    });

    ipcMain.handle('db:list-crisis-seasons', () => {
      const dbSeasons = clientDb.listCrisisSeasons();
      const cc = loadCustomCrisisStore();
      const out = dbSeasons.map((s) => {
        const rbs = {};
        for (const [k, arr] of Object.entries(s.runesByStage || {})) {
          rbs[k] = Array.isArray(arr) ? arr.slice() : [];
        }
        return Object.assign({}, s, { runes: s.runes.slice(), runesByStage: rbs, stageIds: Array.isArray(s.stageIds) ? s.stageIds.slice() : [] });
      });
      const byId = new Map(out.map((s) => [s.seasonId, s]));
      for (const s of (cc.seasons || [])) {
        if (!byId.has(s.seasonId)) {
          const entry = { seasonId: s.seasonId, nameZh: s.name || s.seasonId, stageId: (s.stageIds && s.stageIds[0]) || null, stageIds: s.stageIds || [], runes: [], runesByStage: {}, source: 'imported' };
          out.push(entry);
          byId.set(s.seasonId, entry);
        }
      }
      for (const tree of (cc.runeTrees || [])) {
        const sid = tree.seasonId || 'imported_custom';
        if (!byId.has(sid)) {
          const entry = { seasonId: sid, nameZh: tree.seasonName || '自定义导入词条树', stageId: tree.stageId, stageIds: [tree.stageId], runes: [], runesByStage: {}, source: 'imported' };
          out.push(entry);
          byId.set(sid, entry);
        }
        const season = byId.get(sid);
        if (tree.stageId && !season.stageIds.includes(tree.stageId)) season.stageIds.push(tree.stageId);
        if (tree.stageId && !season.runesByStage[tree.stageId]) season.runesByStage[tree.stageId] = [];
        // Replace placeholder comment-only runes if a full real tree is imported for that stage
        if (tree.stageId && (tree.runes || []).length > 1) {
          season.runes = season.runes.filter((x) => !(x.stageId === tree.stageId && /:comment_\d+$/.test(String(x.runeId || ''))));
          season.runesByStage[tree.stageId] = season.runesByStage[tree.stageId].filter((x) => !/:comment_\d+$/.test(String(x.runeId || '')));
        }
        const existing = new Set(season.runes.map((r) => r.runeId));
        const existingStage = new Set((tree.stageId ? season.runesByStage[tree.stageId] : []).map((r) => r.runeId));
        for (const r of (tree.runes || [])) {
          const item = Object.assign({ stageId: tree.stageId, seasonId: sid }, r);
          if (!existing.has(item.runeId)) {
            season.runes.push(item);
            existing.add(item.runeId);
          }
          if (tree.stageId && !existingStage.has(item.runeId)) {
            season.runesByStage[tree.stageId].push(item);
            existingStage.add(item.runeId);
          }
        }
      }
      if ((cc.manualRunes || []).length) {
        const manualSeason = {
          seasonId: 'manual_emergency',
          nameZh: '应急手工录入词条',
          stageId: null,
          stageIds: [],
          runes: cc.manualRunes,
          runesByStage: {},
          source: 'manual',
        };
        out.push(manualSeason);
      }
      return out;
    });

    ipcMain.handle('db:get-range-grid', (_ev, rangeId) => clientDb.getRangeGrid(rangeId));

    ipcMain.handle('presets:list', () => getAllPresetsFull());
    ipcMain.handle('presets:save-override', (_ev, preset) => {
      const v = sim.presets.validatePresetCard(preset);
      if (!v.ok) return { ok: false, errors: v.errors, presets: getAllPresetsFull() };
      sim.presets.registerPreset(preset);
      const saved = store.readJson('presets.json', {}) || {};
      saved[preset.presetId] = preset;
      store.writeJson('presets.json', saved);
      return { ok: true, presets: getAllPresetsFull() };
    });

    // Simulation, Downgrade Prober, 50-Account Roster Matcher, AI Sandbox
    ipcMain.handle('sim:resolve-operator-stats', (_ev, charId, build) => {
      const resolved = io.resolveOperatorStatsWithOverlay(
        charId,
        build,
        clientDb,
        loadCustomOperatorsMap(),
        (id) => sim.presets.getPreset(id)
      );
      if (resolved) return resolved;
      throw new Error(`未找到干员 ${charId}`);
    });

    ipcMain.handle('sim:simulate-playbook', (_ev, playbook, opts) => {
      const pb = playbook || ensureActivePlaybook();
      activePlaybook = pb;
      const res = simulatePlaybookWithOverlays(pb, opts || {});
      lastSimResult = res;
      // Live hot-sync to an already-open HUD & MuMu auto-pause scheduler whenever the author tweaks the timeline!
      if (hudHandle && !opts?.skipHudSync) {
        try {
          openOrUpdateHud({ playbook: pb, simResult: res });
        } catch (_) { /* keep sim non-blocking */ }
      }
      return res;
    });

    ipcMain.handle('roster:probe-downgrades', (_ev, playbook, opts) => {
      const pb = playbook || ensureActivePlaybook();
      activePlaybook = pb;
      const report = roster.probeDowngrades(pb, Object.assign({}, opts || {}, {
        simulatePlaybook: simulatePlaybookWithOverlays,
      }));
      const pbHash = sim.sandboxBridge.hashPlaybook(pb);
      cachedProbes.set(pbHash, report);
      return Object.assign({}, report, {
        perOperator: report.layer1 ? report.layer1.perOperator : {},
        hardFloors: report.layer1 ? report.layer1.hardFloors : {},
        hardLockedPotentials: report.layer1 ? report.layer1.hardLockedPotentials : [],
        vanguardPool: report.layer1 ? report.layer1.vanguardPool : null,
        aggroFlips: (report.alerts || []).filter((a) => a.code === 'DEPLOY_ORDER_INVERSION'),
        jointBaseline: report.layer2 ? report.layer2.jointSafeBuilds : null,
        elapsedMs: report.stats ? report.stats.elapsedMs : 0,
      });
    });

    ipcMain.handle('roster:match-guild', (_ev, playbook, accountIdsOrNull, opts) => {
      const pb = playbook || ensureActivePlaybook();
      activePlaybook = pb;
      let accounts = loadAccountsList();
      if (Array.isArray(accountIdsOrNull) && accountIdsOrNull.length > 0) {
        const allow = new Set(accountIdsOrNull);
        accounts = accounts.filter((a) => allow.has(a.accountId));
      }
      const pbHash = sim.sandboxBridge.hashPlaybook(pb);
      const cachedProbe = cachedProbes.get(pbHash) || undefined;
      const matchRes = roster.matchGuildRoster(pb, accounts, Object.assign({}, opts || {}, {
        simulatePlaybook: simulatePlaybookWithOverlays,
        probe: (opts && opts.probe) || cachedProbe,
      }));
      return Object.assign({}, matchRes, {
        elapsedMs: matchRes.stats.elapsedMs,
        summary: Object.assign({
          total: matchRes.stats.accounts,
          pruned: matchRes.stats.pruned,
          simsRun: matchRes.stats.simsRun,
          cacheHits: matchRes.stats.cacheHits,
          tierCounts: matchRes.stats.tierCounts,
        }, matchRes.stats.tierCounts),
      });
    });

    ipcMain.handle('sandbox:call', (_ev, methodName, args) => {
      ensureActivePlaybook();
      switch (methodName) {
        case 'getBattlefieldSnapshot':
          return sandboxBridge.getBattlefieldSnapshot(args || {});
        case 'inspectWaveOrRoute':
          return sandboxBridge.inspectWaveOrRoute(typeof args === 'string' ? args : (args && (args.targetId || args.id || args.enemyId || args.waveId)));
        case 'queryCounterOperators':
          return sandboxBridge.queryCounterOperators(args || {});
        case 'getOperatorPrimitives':
          return sandboxBridge.getOperatorPrimitives(args || {});
        case 'getCurrentPlaybookState':
          return sandboxBridge.getCurrentPlaybookState();
        case 'simulatePlaybookPatch': {
          if (Array.isArray(args)) return sandboxBridge.simulatePlaybookPatch(args, {});
          const a = args || {};
          return sandboxBridge.simulatePlaybookPatch(a.patchOps || a.ops || [], a.opts || (a.accountId ? { accountId: a.accountId } : {}));
        }
        case 'evaluatePlaybookStability':
          return sandboxBridge.evaluatePlaybookStability(args || {});
        case 'rankCandidateProposals':
          return sandboxBridge.rankCandidateProposals(args || {});
        case 'submitVerifiedProposal': {
          const a = args || {};
          return sandboxBridge.submitVerifiedProposal(a.planJson || a.plan || a, a.rationale || '');
        }
        default:
          throw new Error(`未知沙盒方法: ${methodName}`);
      }
    });

    // Playbooks
    ipcMain.handle('playbooks:list', () => {
      const ids = store.listPlaybooks();
      const items = ids.map((id) => {
        const pb = store.readPlaybook(id, null);
        return {
          id,
          name: (pb && pb.name) || id,
          stageId: (pb && (pb.stageId || (pb.stage && pb.stage.stageId))) || null,
          operatorCount: (pb && Array.isArray(pb.operators)) ? pb.operators.length : 0,
          actionCount: (pb && Array.isArray(pb.actions)) ? pb.actions.length : 0,
          source: 'saved',
        };
      });
      if (!items.some((x) => x.id === 'default')) {
        const def = clientDb.buildDefaultDemoPlaybook();
        items.unshift({
          id: 'default',
          name: def.name,
          stageId: def.stageId,
          operatorCount: def.operators.length,
          actionCount: def.actions.length,
          source: 'builtin-demo',
        });
      }
      return items;
    });

    ipcMain.handle('playbooks:load', (_ev, id) => {
      const targetId = id || 'default';
      let pb = store.readPlaybook(targetId, null);
      if (!pb && targetId === 'default') {
        pb = clientDb.buildDefaultDemoPlaybook();
      }
      if (!pb) {
        const list = store.listPlaybooks();
        pb = list.length ? store.readPlaybook(list[0], null) : clientDb.buildDefaultDemoPlaybook();
      }
      activePlaybook = pb;
      return pb;
    });

    ipcMain.handle('playbooks:save', (_ev, playbook) => {
      if (!playbook || typeof playbook !== 'object') throw new Error('无效战术轴对象');
      const id = io.sanitizeFileName(playbook.id || playbook.name || `playbook_${Date.now()}`);
      const toSave = Object.assign({}, playbook, { id, updatedAt: new Date().toISOString() });
      const filePath = store.writePlaybook(id, toSave);
      activePlaybook = toSave;
      cachedProbes.clear();
      return { ok: true, id, filePath, playbook: toSave };
    });

    // Accounts
    ipcMain.handle('accounts:list', () => loadAccountsList());

    ipcMain.handle('accounts:import-text', (_ev, rawText, sourceName) => {
      const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
      const parsed = JSON.parse(text);
      const customOps = loadCustomOperatorsMap();
      const presetCards = getAllPresetsFull();
      const imported = roster.importAccounts(parsed, {
        names: sourceName ? [sourceName] : undefined,
        aliasResolver: (name) => io.resolveAliasWithOverlay(name, clientDb, customOps, presetCards),
      });
      const accounts = mergeAndSaveAccounts(imported.accounts);
      return { ok: true, importedCount: imported.accounts.length, accounts, stats: imported.stats, errors: imported.errors };
    });

    ipcMain.handle('accounts:import-dialog', async () => {
      const pick = await dialog.showOpenDialog(mainWindow || undefined, {
        title: '批量导入森空岛 / MAA 账号 JSON',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: '账号 JSON', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
      });
      if (pick.canceled || !pick.filePaths.length) return { canceled: true, accounts: loadAccountsList() };
      const allImported = [];
      const errors = [];
      const customOps = loadCustomOperatorsMap();
      const presetCards = getAllPresetsFull();
      const aliasResolver = (name) => io.resolveAliasWithOverlay(name, clientDb, customOps, presetCards);
      for (const fp of pick.filePaths) {
        try {
          const native = io.toNativePath(fp);
          const raw = JSON.parse(fs.readFileSync(native, 'utf8').replace(/^\uFEFF/, ''));
          const baseName = path.basename(native, path.extname(native));
          const res = roster.importAccounts(raw, { names: [baseName], aliasResolver });
          allImported.push(...res.accounts);
          errors.push(...res.errors);
        } catch (err) {
          errors.push({ file: fp, message: err.message });
        }
      }
      const accounts = mergeAndSaveAccounts(allImported);
      return { canceled: false, importedCount: allImported.length, accounts, errors };
    });

    ipcMain.handle('accounts:delete', (_ev, accountId) => {
      const next = loadAccountsList().filter((a) => a.accountId !== accountId);
      saveAccountsList(next);
      return { ok: true, accounts: next };
    });

    ipcMain.handle('accounts:generate-demo', (_ev, count = 50) => {
      const pb = ensureActivePlaybook();
      const demo = clientDb.generateDemoAccounts(count, pb);
      const accounts = saveAccountsList(demo.accounts);
      return { ok: true, accounts, stats: demo.stats };
    });

    // Universal 3-Channel Import / Export
    ipcMain.handle('io:import-universal', (_ev, payload) => {
      try {
        return processUniversalImport(payload || {});
      } catch (err) {
        return { ok: false, detectedType: 'error', summary: err.message, data: null, warnings: err.errors || [] };
      }
    });

    ipcMain.handle('io:open-import-dialog', async () => {
      const pick = await dialog.showOpenDialog(mainWindow || undefined, {
        title: '三通道通用导入 (.akpack / .db底座库 / 关卡JSON / 敌人表 / 词条表 / 账号 / 时间轴)',
        properties: ['openFile'],
        filters: [
          { name: 'Mujica 支持格式', extensions: ['akpack', 'db', 'sqlite', 'json', 'csv', 'tsv'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (pick.canceled || !pick.filePaths.length) return { canceled: true, ok: false };
      const native = io.toNativePath(pick.filePaths[0]);
      const baseName = path.basename(native);
      const isDb = /\.(?:db|sqlite|sqlite3)$/i.test(baseName);
      const res = isDb
        ? processUniversalImport({ kind: 'client_db', fileName: baseName, filePath: native })
        : processUniversalImport({ fileName: baseName, base64: fs.readFileSync(native).toString('base64') });
      return Object.assign({ canceled: false, filePath: native }, res);
    });

    ipcMain.handle('io:export-akpack-dialog', async (_ev, payload = {}) => {
      const pb = payload.playbook || ensureActivePlaybook();
      const defaultName = io.sanitizeFileName((payload.name || pb.name || 'mujica_pack').replace(/\.akpack$/i, '')) + '.akpack';
      const save = await dialog.showSaveDialog(mainWindow || undefined, {
        title: '导出便携 .akpack 热更包（自动脱敏校验）',
        defaultPath: path.join(userdataDir, 'akpacks', defaultName),
        filters: [{ name: 'Mujica Akpack', extensions: ['akpack'] }],
      });
      if (save.canceled || !save.filePath) return { canceled: true };
      const native = io.toNativePath(save.filePath);
      const customStages = Object.values(loadCustomStagesMap());
      const customOps = Object.values(loadCustomOperatorsMap());
      const customEnemies = Object.values(loadCustomEnemiesMap());
      const cc = loadCustomCrisisStore();

      // Collect any overlay icons persisted under userdata/assets/{avatars,skills,enemies}/
      let overlayAssets = payload.assets;
      if (overlayAssets === undefined) {
        const collected = { avatars: {}, skills: {}, enemies: {} };
        let hasAnyAsset = false;
        for (const kind of ASSET_KINDS) {
          const dir = overlayAssetDirs[kind];
          if (!dir || !fs.existsSync(dir)) continue;
          for (const f of fs.readdirSync(dir)) {
            if (!f.toLowerCase().endsWith('.webp')) continue;
            const fp = path.join(dir, f);
            try {
              const b = fs.readFileSync(fp);
              if (io.isValidWebpBuffer(b) && b.length <= io.MAX_ASSET_ICON_BYTES) {
                collected[kind][f.replace(/\.webp$/i, '')] = b.toString('base64');
                hasAnyAsset = true;
              }
            } catch (_) { /* skip unreadable */ }
          }
        }
        if (hasAnyAsset) overlayAssets = collected;
      }

      const content = {
        meta: Object.assign({ exportedBy: 'Mujica CC Studio', appVersion: pkg.version, dbVersion: clientDb.getClientMeta().dbVersion }, payload.meta || {}),
        stages: Array.isArray(payload.stages) ? payload.stages : customStages,
        crisisRuneTrees: Array.isArray(payload.crisisRuneTrees) ? payload.crisisRuneTrees : (cc.runeTrees || []),
        operatorPresets: Array.isArray(payload.operatorPresets) ? payload.operatorPresets : Object.values(store.readJson('presets.json', {}) || {}),
        windupFrames: Array.isArray(payload.windupFrames) ? payload.windupFrames : loadWindupFrames(),
        playbooks: Array.isArray(payload.playbooks) ? payload.playbooks : [pb],
      };
      if (Array.isArray(payload.customOperators) ? payload.customOperators.length : customOps.length) {
        content.customOperators = Array.isArray(payload.customOperators) ? payload.customOperators : customOps;
      }
      if (Array.isArray(payload.enemies) ? payload.enemies.length : customEnemies.length) {
        content.enemies = Array.isArray(payload.enemies) ? payload.enemies : customEnemies;
      }
      if (overlayAssets && typeof overlayAssets === 'object') {
        content.assets = overlayAssets;
      }
      const buf = io.createAkpack(content, { gzip: payload.gzip !== false, privacy: 'strip' });
      const { warnings } = io.parseAkpack(buf, { withReport: true });
      io.writeFileAtomic(native, buf, { backup: false });
      return { canceled: false, filePath: native, sizeBytes: buf.length, warnings };
    });

    ipcMain.handle('io:export-timeline-dialog', async (_ev, { format = 'timelinetool', playbook, simResult, naming } = {}) => {
      const pb = playbook || ensureActivePlaybook();
      const res = simResult || lastSimResult || simulatePlaybookWithOverlays(pb);
      const { canonicalNodes } = buildHudNodesFromSim(pb, res, { clientDb });
      const ext = format === 'csv' ? '.csv' : (format === 'arkpart' ? '.arkpart.json' : '.json');

      let baseName = pb.name || pb.id || 'timeline';
      if (naming && naming.preset) {
        try {
          baseName = io.buildPresetName(naming.preset, naming.values || {}, naming.config, { tracks: 2 });
        } catch (_) { /* keep default */ }
      }
      // Preserve '#' cleanly in filenames (e.g. #5-799-C-...)
      const fileName = io.sanitizeFileName(baseName) + ext;
      const save = await dialog.showSaveDialog(mainWindow || undefined, {
        title: `导出时间轴 (${format})`,
        defaultPath: path.join(userdataDir, 'exports', fileName),
        filters: format === 'csv'
          ? [{ name: 'CSV 表格', extensions: ['csv'] }]
          : [{ name: 'JSON 时间轴', extensions: ['json'] }],
      });
      if (save.canceled || !save.filePath) return { canceled: true };
      const native = io.toNativePath(save.filePath);
      let warnings = [];
      if (format === 'csv') {
        const csvText = io.toCsv(canonicalNodes, { bom: true });
        io.writeFileAtomic(native, csvText, { backup: false });
        warnings = io.checkAdjacentPauses(canonicalNodes);
      } else if (format === 'arkpart') {
        const doc = io.toArkpart(canonicalNodes, 'overview', { name: baseName });
        io.writeJsonAtomic(native, doc, { backup: false });
      } else {
        const doc = io.toTimelineToolJson(canonicalNodes, { name: baseName, naming });
        warnings = doc.warnings || [];
        io.writeJsonAtomic(native, doc, { backup: false });
      }
      return { canceled: false, filePath: native, nodeCount: canonicalNodes.length, warnings };
    });

    // Runtime & MuMu 12 HUD
    ipcMain.handle('runtime:get-status', () => buildRuntimeStatus());

    ipcMain.handle('runtime:quick-connect-mumu', async (_ev, opts = {}) => {
      const o = opts || {};
      if (o.customAdbPath) {
        mumuCtrl.options.adbPath = o.customAdbPath;
        mumuCtrl.adbPath = o.customAdbPath;
        store.updateSettings({ adbPath: o.customAdbPath });
      }
      // 1) Auto-detect MuMu 12 & auto-bind first online instance
      let instances = [];
      try {
        await mumuCtrl.detect();
        instances = await mumuCtrl.refreshInstances();
      } catch (_) { instances = []; }
      const onlineList = instances.filter((i) => i.status === 'device');
      if (onlineList.length > 0 && (!mumuCtrl.serial || !onlineList.some((i) => i.serial === mumuCtrl.serial))) {
        try {
          await mumuCtrl.selectInstance(onlineList[0].serial);
          store.updateSettings({ selectedSerial: onlineList[0].serial });
        } catch (_) { /* keep going */ }
      }
      // 2) Auto-start or attach CostRuler (ws:2606)
      let rulerRes = { ok: false, mode: 'idle' };
      try {
        rulerRes = await rulerSidecar.start();
        if (rulerRes.ok) rulerClient.connect();
      } catch (err) {
        rulerRes = { ok: false, error: err && err.message ? err.message : String(err) };
      }
      // 3) Auto-arm pause if requested
      if (o.autoArmPause !== undefined) {
        mumuCtrl.arm(Boolean(o.autoArmPause));
        store.updateSettings({ autoPauseArmed: mumuCtrl.scheduler.armed });
      }
      // 4) Open/refresh Spotlight HUD & push current timeline
      const hudRes = openOrUpdateHud({
        playbook: o.playbook,
        simResult: o.simResult,
        accountLabel: o.accountLabel,
        mode: o.mode,
      });
      const st = broadcastRuntimeStatus();
      const adbOk = Boolean(st.adb && st.adb.selectedSerial);
      const summary = adbOk
        ? `已连 MuMu (${st.adb.selectedSerial}) · 悬浮窗已开`
        : '悬浮窗已开（未检出运行中的 MuMu 12）';
      return {
        ok: true,
        adbConnected: adbOk,
        serial: st.adb && st.adb.selectedSerial,
        instances,
        ruler: rulerRes,
        hud: hudRes,
        summary,
        status: st,
      };
    });

    ipcMain.handle('runtime:disconnect-mumu', () => {
      try { rulerClient.close(); } catch (_) { /* ignore */ }
      try { rulerSidecar.stop(); } catch (_) { /* ignore */ }
      if (hudHandle) {
        try { hudHandle.close(); } catch (_) { /* ignore */ }
        hudHandle = null;
      }
      return { ok: true, status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('runtime:start-cost-ruler', async () => {
      const startRes = await rulerSidecar.start();
      if (startRes.ok) {
        rulerClient.connect();
      }
      return { result: startRes, status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('runtime:stop-cost-ruler', () => {
      rulerClient.close();
      rulerSidecar.stop();
      return { ok: true, status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('runtime:toggle-demo-ticker', (_ev, enabled, opts = {}) => {
      if (enabled) {
        const pb = ensureActivePlaybook();
        rulerClient.startMock(Object.assign({
          startFrame: 0,
          endFrame: (pb && pb.maxFrames) || 2100,
          startCost: (pb && pb.stage && pb.stage.options && pb.stage.options.initialCost) || 18,
          fps: 30,
          speed: 1,
        }, opts));
      } else {
        rulerClient.stopMock();
      }
      return { ok: true, mockMode: rulerClient.state === 'mock', status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('runtime:detect-mumu', async (_ev, customAdbPath) => {
      if (customAdbPath) {
        mumuCtrl.options.adbPath = customAdbPath;
        mumuCtrl.adbPath = customAdbPath;
        store.updateSettings({ adbPath: customAdbPath });
      }
      const detected = await mumuCtrl.detect();
      const instances = await mumuCtrl.refreshInstances();
      if (!mumuCtrl.serial && instances.length === 1 && instances[0].status === 'device') {
        try { await mumuCtrl.selectInstance(instances[0].serial); } catch (_) { /* ignore */ }
      }
      return { detected, instances, status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('runtime:select-mumu', async (_ev, serial) => {
      if (!serial) return { ok: false, error: '未选择实例' };
      await mumuCtrl.selectInstance(String(serial));
      store.updateSettings({ selectedSerial: String(serial) });
      return { ok: true, serial: mumuCtrl.serial, status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('runtime:test-mumu-pause', () => {
      const res = mumuCtrl.testPause();
      if (hudHandle && hudHandle.window && !hudHandle.window.isDestroyed()) {
        hudHandle.sendPauseFired({ nodeId: null, frame: rulerClient.lastTick ? rulerClient.lastTick.frame : 0, kind: 'fired' });
      }
      return res;
    });

    ipcMain.handle('runtime:set-auto-pause-armed', (_ev, armed, leadFrames) => {
      mumuCtrl.arm(Boolean(armed));
      if (leadFrames != null && Number.isFinite(Number(leadFrames))) {
        mumuCtrl.scheduler.pauseLeadFrames = Math.max(0, Math.round(Number(leadFrames)));
      }
      store.updateSettings({
        autoPauseArmed: mumuCtrl.scheduler.armed,
        pauseLeadFrames: mumuCtrl.scheduler.pauseLeadFrames,
      });
      return { ok: true, status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('runtime:launch-timeline-tool', (_ev, { playbook, simResult, elevate = false } = {}) => {
      const pb = playbook || ensureActivePlaybook();
      const res = simResult || lastSimResult || clientDb.simulateWithDb(pb);
      const { canonicalNodes } = buildHudNodesFromSim(pb, res, { clientDb });
      const exportDir = path.join(userdataDir, 'exports');
      const exported = runtime.exportTimelineToolJson(canonicalNodes, {
        dir: exportDir,
        name: pb.name || '#5-799-C-Mujica',
      });
      const launched = runtime.launchTimelineTool({
        resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
        devRoot: path.join(__dirname, '..'),
        jsonPath: exported.path,
        passFileArg: false,
        elevate: Boolean(elevate),
      });
      return { exported, launched };
    });

    ipcMain.handle('hud:open', (_ev, opts) => {
      const r = openOrUpdateHud(opts || {});
      return { ok: r.ok, reopened: r.reopened, reminderCount: r.reminderCount, pauseCount: r.pauseCount, warnings: r.warnings, status: buildRuntimeStatus() };
    });

    ipcMain.handle('hud:close', () => {
      if (hudHandle) hudHandle.close();
      hudHandle = null;
      return { ok: true, status: broadcastRuntimeStatus() };
    });

    ipcMain.handle('hud:push-timeline', (_ev, opts) => {
      const r = openOrUpdateHud(opts || {});
      return { ok: r.ok, reminderCount: r.reminderCount, pauseCount: r.pauseCount, warnings: r.warnings, status: buildRuntimeStatus() };
    });
  }

  // -------------------------------------------------------------------------
  // Main Window & Automated Screenshot Hooks
  // -------------------------------------------------------------------------
  function createMainWindow() {
    const win = new BrowserWindow({
      width: 1540,
      height: 960,
      minWidth: 1200,
      minHeight: 720,
      backgroundColor: '#0b111b',
      title: 'Mujica CC Studio — 危机合约一体化战术工作台',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
      },
    });
    mainWindow = win;
    win.once('ready-to-show', () => {
      if (isCaptureMode && win.showInactive) win.showInactive();
      else win.show();
    });
    const query = {};
    if (cli.captureTab) query.tab = cli.captureTab;
    if (cli.capturePlaybook) query.playbook = cli.capturePlaybook;
    win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query });

    if (cli.captureUi) {
      win.webContents.once('did-finish-load', () => {
        setTimeout(async () => {
          try {
            const absPath = path.resolve(io.toNativePath(cli.captureUi));
            fs.mkdirSync(path.dirname(absPath), { recursive: true });
            const img = await win.webContents.capturePage();
            const size = img.getSize();
            fs.writeFileSync(absPath, img.toPNG());
            console.log(`CAPTURE_UI_OK ${absPath} ${size.width}x${size.height}`);
          } catch (err) {
            console.error('CAPTURE_UI_ERR', err);
            process.exitCode = 1;
          } finally {
            await shutdownAll();
            app.exit(process.exitCode || 0);
          }
        }, 1500);
      });
    }

    win.on('closed', () => { mainWindow = null; });
    return win;
  }

  async function shutdownAll() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    try { rulerClient.close(); } catch (_) { /* ignore */ }
    try { rulerSidecar.stop(); } catch (_) { /* ignore */ }
    try { await mumuCtrl.close(); } catch (_) { /* ignore */ }
    try { if (hudHandle) hudHandle.close(); } catch (_) { /* ignore */ }
    try { clientDb.close(); } catch (_) { /* ignore */ }
  }

  app.on('before-quit', () => { void shutdownAll(); });
  app.on('window-all-closed', () => {
    if (!cli.captureHud) {
      void shutdownAll().then(() => app.quit());
    }
  });

  app.whenReady().then(async () => {
    // Temp directory / WinRAR / 7-Zip guard
    if (!cli.skipTempGuard && !isCaptureMode) {
      const guard = io.checkTempDirectoryGuard(process.execPath);
      if (guard.blocked) {
        dialog.showMessageBoxSync({
          type: 'error',
          title: '请先解压压缩包再运行 Mujica CC Studio',
          message: '检测到程序正在临时目录中运行，已阻止启动以防止本地数据丢失',
          detail: guard.reason,
          buttons: ['退出'],
        });
        await shutdownAll();
        app.quit();
        return;
      }
    }

    if (protocol && typeof protocol.handle === 'function') {
      protocol.handle('mujica-asset', (request) => handleMujicaAssetRequest(request.url, assetDirs, overlayAssetDirs));
    }

    registerIpcHandlers();

    if (cli.captureHud) {
      let pb = null;
      if (cli.capturePlaybook) {
        try { pb = store.readPlaybook(cli.capturePlaybook); } catch (_) { pb = null; }
      }
      if (!pb) pb = clientDb.buildDefaultDemoPlaybook();
      activePlaybook = pb;
      const simRes = clientDb.simulateWithDb(pb);
      lastSimResult = simRes;
      const absPath = path.resolve(io.toNativePath(cli.captureHud));
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      const opened = openOrUpdateHud({
        playbook: pb,
        simResult: simRes,
        accountLabel: '森空岛-满配号#01',
        initialMode: cli.captureHudMode || undefined,
        mode: cli.captureHudMode || undefined,
        capturePath: null, // we handle capture cleanly here with CAPTURE_HUD_OK log
      });
      // Position playhead inside active action window so dual tracks + alerts look vivid
      const hudWin = opened.hud.window;
      hudWin.webContents.once('did-finish-load', () => {
        if (cli.captureHudMode) {
          opened.hud.sendState({ mode: cli.captureHudMode });
        }
        const firstInteresting = (simRes.compiledTimeline || []).find((e) => e.frame >= 400 && (e.action === 'deploy' || e.action === 'skill'));
        const tickFrame = firstInteresting ? Math.max(0, firstInteresting.frame - 120) : 615;
        opened.hud.sendTick({ frame: tickFrame, cost: 24, fps: 30, state: 'in_battle' });
        setTimeout(async () => {
          try {
            const img = await hudWin.webContents.capturePage();
            const size = img.getSize();
            fs.writeFileSync(absPath, img.toPNG());
            console.log(`CAPTURE_HUD_OK ${absPath} ${size.width}x${size.height}`);
          } catch (err) {
            console.error('CAPTURE_HUD_ERR', err);
            process.exitCode = 1;
          } finally {
            await shutdownAll();
            app.exit(process.exitCode || 0);
          }
        }, 1200);
      });
      return;
    }

    createMainWindow();
  });
}

if ((process.type === 'browser' || require.main === module) && !process.env.MUJICA_NO_AUTOSTART) {
  startApp();
}

module.exports = {
  parseCliFlags,
  isAllowedExternalUrl,
  buildHudNodesFromSim,
  buildHudMapMini,
  normalizeCustomStageToBundle,
  resolveAssetDir,
  resolveAssetDirs,
  resolveAvatarsDir,
  countWebpFiles,
  countAvatars,
  parseMujicaAssetRequest,
  parseAvatarAssetRequest,
  buildAvatarPlaceholderSvg,
  buildSkillPlaceholderSvg,
  buildEnemyPlaceholderSvg,
  handleMujicaAssetRequest,
  ALLOWED_EXTERNAL_PREFIXES,
};
