'use strict';
/**
 * TacticalSandboxBridge: 6 token-bounded, pure-JSON functions for AI / MCP
 * strategists. Zero DOM / zero Electron. All outputs are JSON-serializable and
 * compact (snapshot well under ~6 KB).
 *
 *   1. getBattlefieldSnapshot({ windowFrames, minEnemyLevel = 'ELITE', compact = true })
 *   2. inspectWaveOrRoute(targetId)
 *   3. queryCounterOperators({ tags, excludeImmunities, useGuildAccountPool })
 *   4. getCurrentPlaybookState()
 *   5. simulatePlaybookPatch(patchOps, { accountId })
 *   6. submitVerifiedProposal(planJson, rationale)
 *
 * context: {
 *   playbook,                                   // current playbook (see forward_sim)
 *   accountPool?: { accounts: [{ accountId, name, operators: { [charId]: { elite, level, potential(1..6), skillLevel, moduleLevel } } }] },
 *   proposals?: [],                             // accepted proposals are pushed here
 *   onProposal?: (proposal) => void
 * }
 */

const crypto = require('node:crypto');
const { simulatePlaybook, compileRoute, compileRouteTimeline } = require('./forward_sim');
const { applyRunesToStage, applyRunesToEnemy } = require('./rune_engine');
const presets = require('./presets');
const PC = require('./primitive_catalog');
const { queryCounterOperatorsFull } = require('./counter_recommender');
const { evaluatePlaybookStability, rankCandidateProposals } = require('./stability_scorer');
const { FPS, formatClock } = require('./constants');

const LEVEL_RANK = { NORMAL: 0, ELITE: 1, BOSS: 2 };
const SNAPSHOT_BYTE_BUDGET = 6000;

function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
function r1(x) { return Math.round(Number(x || 0) * 10) / 10; }

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
function hashPlaybook(pb) {
  return crypto.createHash('sha1').update(stableStringify(pb)).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Patch application
// ---------------------------------------------------------------------------
function decodePointer(path) {
  if (path === '' || path === '/') return [];
  return String(path).replace(/^\//, '').split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function applyPointerOp(doc, op) {
  const parts = decodePointer(op.path);
  if (!parts.length) throw new Error('cannot patch document root');
  let parent = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = Array.isArray(parent) ? Number(parts[i]) : parts[i];
    if (parent[k] == null) {
      if (op.op === 'remove') throw new Error(`path not found: ${op.path}`);
      parent[k] = /^\d+$/.test(parts[i + 1]) || parts[i + 1] === '-' ? [] : {};
    }
    parent = parent[k];
  }
  const last = parts[parts.length - 1];
  if (Array.isArray(parent)) {
    const idx = last === '-' ? parent.length : Number(last);
    if (op.op === 'add') parent.splice(idx, 0, clone(op.value));
    else if (op.op === 'replace') { if (idx >= parent.length) throw new Error(`index out of range: ${op.path}`); parent[idx] = clone(op.value); }
    else if (op.op === 'remove') { if (idx >= parent.length) throw new Error(`index out of range: ${op.path}`); parent.splice(idx, 1); }
  } else {
    if (op.op === 'add' || op.op === 'replace') parent[last] = clone(op.value);
    else if (op.op === 'remove') { if (!(last in parent)) throw new Error(`path not found: ${op.path}`); delete parent[last]; }
  }
}

function applyPatchOps(playbook, patchOps) {
  const pb = clone(playbook || {});
  pb.actions = pb.actions || [];
  pb.operators = pb.operators || [];
  for (const op of (patchOps || [])) {
    if (!op || !op.op) throw new Error('patch op missing "op"');
    switch (op.op) {
      case 'add': case 'replace': case 'remove':
        applyPointerOp(pb, op); break;
      case 'addAction': pb.actions.push(clone(op.action)); break;
      case 'removeAction': {
        const before = pb.actions.length;
        pb.actions = pb.actions.filter((a) => a.id !== op.actionId);
        if (pb.actions.length === before) throw new Error(`action not found: ${op.actionId}`);
        break;
      }
      case 'updateAction': {
        const a = pb.actions.find((x) => x.id === op.actionId);
        if (!a) throw new Error(`action not found: ${op.actionId}`);
        const set = clone(op.set || {});
        if (set.intent) a.intent = Object.assign({}, a.intent || {}, set.intent);
        delete set.intent;
        Object.assign(a, set);
        break;
      }
      case 'setBuild': {
        const o = pb.operators.find((x) => x.unitId === op.unitId);
        if (!o) throw new Error(`operator not found: ${op.unitId}`);
        o.build = Object.assign({}, o.build || {}, clone(op.build || {}));
        if (o.stats && o.presetId) delete o.stats;
        break;
      }
      case 'addOperator': pb.operators.push(clone(op.operator)); break;
      case 'removeOperator':
        pb.operators = pb.operators.filter((x) => x.unitId !== op.unitId);
        pb.actions = pb.actions.filter((a) => a.unitId !== op.unitId);
        break;
      case 'setStage': pb.stage = Object.assign({}, pb.stage || {}, clone(op.set || {})); break;
      default: throw new Error(`unsupported patch op: ${op.op}`);
    }
  }
  return pb;
}

function applyAccount(pb, accountPool, accountId) {
  if (!accountId) return { playbook: pb, gaps: [] };
  const acc = ((accountPool && accountPool.accounts) || []).find((a) => a.accountId === accountId);
  if (!acc) throw new Error(`unknown account ${accountId}`);
  const gaps = [];
  for (const o of pb.operators) {
    const charId = o.charId || (o.presetId ? (presets.getPreset(o.presetId) || {}).charId : (o.stats && o.stats.charId));
    if (!charId) continue;
    if (o.support) continue; // borrowed support unit keeps its own build
    const owned = acc.operators && acc.operators[charId];
    if (!owned) { gaps.push(charId); continue; }
    if (o.presetId) {
      o.build = Object.assign({}, o.build || {}, {
        potential: owned.potential != null ? owned.potential : 1,
        trust: owned.trust != null ? owned.trust : (o.build && o.build.trust),
        skillLevel: owned.skillLevel
      });
      delete o.stats;
    }
  }
  return { playbook: pb, gaps };
}

// ---------------------------------------------------------------------------
// Compact views
// ---------------------------------------------------------------------------
function immList(imm) {
  return Object.keys(imm || {}).filter((k) => imm[k] === true).map((k) => k.replace(/Immune$/, ''));
}

function compactViolation(v) {
  const o = { f: v.frame, type: v.type, sev: v.severity };
  if (v.unitId) o.unit = v.unitId;
  if (v.enemyId) o.enemy = v.enemyId;
  if (v.actionId) o.action = v.actionId;
  if (v.shortByFrames != null) o.shortF = v.shortByFrames;
  if (v.shortByDp != null) o.shortDp = v.shortByDp;
  return o;
}

function compactSnapshot(s) {
  if (!s) return null;
  return {
    frame: s.frame, clock: s.clock || formatClock(s.frame || 0), dp: s.dp,
    violation: s.violation ? compactViolation(Object.assign({ frame: s.frame }, s.violation)) : null,
    units: (s.units || []).map((u) => ({ id: u.unitId, on: u.deployed, sp: u.sp, spCost: u.spCost, ch: u.charges, act: u.skillActive, rdy: u.framesUntilSkillReady, rdp: u.redeployRemainingFrames })),
    enemies: (s.enemies || []).slice(0, 8).map((e) => ({ id: e.id, hpPct: e.hpPct, ph: e.phase, ep: e.ep, epMax: e.epThreshold, st: e.statuses }))
  };
}

function compactResult(res, token) {
  return {
    passed: res.passed,
    token,
    elapsedMs: Math.round(res.elapsedMs * 1000) / 1000,
    totalFrames: res.totalFrames,
    violations: res.violations.filter((v) => v.severity === 'error').slice(0, 8).map(compactViolation),
    warnings: res.violations.filter((v) => v.severity !== 'error').length,
    controlGaps: res.controlGaps.slice(0, 5),
    immuneConflicts: res.immuneConflicts.slice(0, 5).map((c) => ({ f: c.frame, unit: c.unitId, enemy: c.enemyId, imm: c.immunity, prim: c.primitive })),
    metrics: res.metrics,
    deployOrder: res.deployOrder.map((d) => [d.frame, d.unitId, d.cost]),
    failureFrameSnapshot: compactSnapshot(res.failureFrameSnapshot)
  };
}

// ---------------------------------------------------------------------------
// Bridge factory
// ---------------------------------------------------------------------------
function createTacticalSandboxBridge(context) {
  const ctx = context || {};
  const verified = new Map(); // token -> { playbook, result }
  let lastResult = null;

  function currentPlaybook() { return ctx.playbook || { operators: [], enemies: [], actions: [] }; }
  function runSim(pb, opts) {
    if (typeof ctx.simulatePlaybook === 'function') return ctx.simulatePlaybook(pb, opts);
    return simulatePlaybook(pb, opts);
  }
  function getPrimsForChar(charId) {
    if (typeof ctx.getOperatorPrimitives === 'function') return ctx.getOperatorPrimitives(charId) || [];
    if (ctx.clientDb && typeof ctx.clientDb.getOperatorPrimitives === 'function') return ctx.clientDb.getOperatorPrimitives(charId) || [];
    return [];
  }

  function runCurrent() {
    if (!lastResult || lastResult.hash !== hashPlaybook(currentPlaybook())) {
      const pb = currentPlaybook();
      lastResult = { hash: hashPlaybook(pb), result: runSim(pb) };
    }
    return lastResult.result;
  }

  function getBattlefieldSnapshot(args) {
    const a = args || {};
    const minRank = LEVEL_RANK[String(a.minEnemyLevel || 'ELITE').toUpperCase()] != null ? LEVEL_RANK[String(a.minEnemyLevel || 'ELITE').toUpperCase()] : 1;
    const compact = a.compact !== false;
    const w = a.windowFrames;
    const win = Array.isArray(w) ? [Number(w[0]) || 0, Number(w[1] == null ? Infinity : w[1])] : (w != null ? [0, Number(w)] : [0, Infinity]);
    const pb = currentPlaybook();
    const stage = applyRunesToStage(pb.stage || {}, (pb.stage && pb.stage.runes) || []);
    const runeCounts = {};
    for (const r of (stage.runes || [])) runeCounts[r.key] = (runeCounts[r.key] || 0) + 1;
    const filteredOut = { NORMAL: 0, ELITE: 0, BOSS: 0, outsideWindow: 0 };
    const enemies = [];
    for (let i = 0; i < (pb.enemies || []).length; i++) {
      const def = pb.enemies[i];
      const lv = String(def.level || def.enemyLevel || 'NORMAL').toUpperCase();
      const spawn = Math.round(Number(def.spawnFrame || 0));
      if (spawn < win[0] || spawn > win[1]) { filteredOut.outsideWindow++; continue; }
      if ((LEVEL_RANK[lv] || 0) < minRank) { filteredOut[lv] = (filteredOut[lv] || 0) + 1; continue; }
      const e = applyRunesToEnemy(Object.assign({}, def, { attributes: Object.assign({}, def.attributes || {}) }), stage.runes || []);
      const at = e.attributes || {};
      const rc = compileRoute(def.route);
      const tl = compileRouteTimeline(rc, Number(at.moveSpeed || 1), stage.moveMultiplier);
      const row = { id: def.id || `${def.enemyId}#${i + 1}`, key: def.enemyId, lv, spawn, hp: Math.round(at.maxHp || 0), atk: Math.round(at.atk || 0), def: Math.round(at.def || 0), res: r1(at.magicResistance), ms: r1(at.moveSpeed || 1), imm: immList(def.immunities), exitF: Number.isFinite(tl.totalFrames) ? spawn + tl.totalFrames : null };
      if (Array.isArray(def.phases) && def.phases.length > 1) row.phases = def.phases.length;
      if (!compact) { row.name = def.name || def.enemyId; row.route = { start: rc.start, cps: rc.cps.length }; row.epRes = at.epResistance || 0; row.epDmgRes = at.epDamageResistance || 0; }
      enemies.push(row);
    }
    enemies.sort((x, y) => (LEVEL_RANK[y.lv] - LEVEL_RANK[x.lv]) || (x.spawn - y.spawn));
    const out = {
      stageId: (pb.stage && pb.stage.stageId) || null,
      window: [win[0], Number.isFinite(win[1]) ? win[1] : null],
      stage: { initialCost: stage.initialCost, maxCost: stage.maxCost, dpPerSec: stage.dpMilliPerSec / 1000, moveMultiplier: stage.moveMultiplier, forbiddenTiles: (stage.forbiddenTiles || []).length, runes: runeCounts },
      enemyCount: (pb.enemies || []).length,
      filteredOut,
      enemies,
      operators: (pb.operators || []).map((o) => ({ unit: o.unitId, char: o.charId || o.presetId || (o.stats && o.stats.charId), s: (o.build && o.build.skillIndex) || o.skillIndex || null, pot: o.build && o.build.potential })),
      truncated: false
    };
    let json = JSON.stringify(out);
    while (json.length > SNAPSHOT_BYTE_BUDGET && out.enemies.length > 1) {
      out.enemies.length = Math.max(1, Math.floor(out.enemies.length * 0.75));
      out.truncated = true;
      json = JSON.stringify(out);
    }
    out.bytes = json.length;
    return out;
  }

  function inspectWaveOrRoute(targetId) {
    const pb = currentPlaybook();
    const stage = applyRunesToStage(pb.stage || {}, (pb.stage && pb.stage.runes) || []);
    const list = (pb.enemies || []).map((d, i) => Object.assign({ _id: d.id || `${d.enemyId}#${i + 1}` }, d));
    let members = list.filter((d) => d._id === targetId);
    let kind = 'enemy';
    if (!members.length) { members = list.filter((d) => d.waveId === targetId); kind = 'wave'; }
    if (!members.length) { members = list.filter((d) => d.enemyId === targetId); kind = 'enemyKey'; }
    if (!members.length) return { found: false, targetId };
    const describe = (d) => {
      const e = applyRunesToEnemy(Object.assign({}, d, { attributes: Object.assign({}, d.attributes || {}) }), stage.runes || []);
      const ms = Number((e.attributes || {}).moveSpeed || 1);
      const rc = compileRoute(d.route);
      const tl = compileRouteTimeline(rc, ms, stage.moveMultiplier);
      return {
        id: d._id, key: d.enemyId, lv: String(d.level || 'NORMAL').toUpperCase(), spawn: Number(d.spawnFrame || 0), motion: rc.motion, ms,
        tilesPerSec: ms * stage.moveMultiplier,
        start: rc.start,
        checkpoints: rc.cps.map((cp, i) => ({ type: cp.type, pos: cp.pos, frames: cp.frames || undefined, eta: Number(d.spawnFrame || 0) + tl.arrivals[i].frame })),
        exitFrame: Number.isFinite(tl.totalFrames) ? Number(d.spawnFrame || 0) + tl.totalFrames : null,
        imm: immList(d.immunities)
      };
    };
    return { found: true, targetId, kind, count: members.length, members: members.slice(0, 12).map(describe), truncated: members.length > 12 };
  }

  function queryCounterOperators(args) {
    const pb = currentPlaybook();
    return queryCounterOperatorsFull(args || {}, {
      clientDb: ctx.clientDb || null,
      customOperators: typeof ctx.getCustomOperators === 'function' ? ctx.getCustomOperators() : (ctx.customOperators || null),
      customPrimitives: typeof ctx.getCustomPrimitives === 'function' ? ctx.getCustomPrimitives() : (ctx.customPrimitives || null),
      accountPool: ctx.accountPool || null,
      activeRunes: (pb.stage && pb.stage.runes) || [],
      currentSquad: pb.operators || [],
    });
  }

  function getOperatorPrimitives(args) {
    const a = typeof args === 'string' ? { charId: args } : (args || {});
    let charId = a.charId || a.query || '';
    if (charId && ctx.clientDb && typeof ctx.clientDb.resolveAliasToCharId === 'function' && !String(charId).startsWith('char_')) {
      charId = ctx.clientDb.resolveAliasToCharId(charId) || charId;
    }
    const prims = charId ? getPrimsForChar(charId) : [];
    const skillIndex = a.skillIndex != null ? Number(a.skillIndex) : null;
    const filtered = skillIndex != null ? prims.filter((p) => p.scope !== 'skill' || p.skillIndex === skillIndex) : prims;
    return {
      charId,
      count: filtered.length,
      catalogCount: PC.CANONICAL_CODES.length,
      primitives: filtered,
    };
  }

  function evaluateStability(args) {
    const a = args || {};
    let pb = currentPlaybook();
    if (a.playbook) pb = clone(a.playbook);
    else if (a.token && verified.has(a.token)) pb = clone(verified.get(a.token).playbook);
    else if (Array.isArray(a.patchOps) && a.patchOps.length) pb = buildPatched(a.patchOps, { accountId: a.accountId }).playbook;

    return evaluatePlaybookStability(pb, {
      simulatePlaybook: (p) => runSim(p),
      accountPool: a.includeSquadCoverage === false ? null : (ctx.accountPool || null),
      rosterModule: ctx.rosterModule || null,
      getOperatorPrimitives: getPrimsForChar,
      maxProbedActions: a.maxProbedActions,
      skipFrameSlack: Boolean(a.skipFrameSlack),
    });
  }

  function rankProposals(args) {
    const a = args || {};
    const rawList = Array.isArray(a.candidates) && a.candidates.length
      ? a.candidates
      : (Array.isArray(ctx.proposals) ? ctx.proposals : []);
    const resolved = [];
    for (let i = 0; i < rawList.length; i++) {
      const c = rawList[i] || {};
      let pb = null;
      if (c.playbook) pb = clone(c.playbook);
      else if (c.token && verified.has(c.token)) pb = clone(verified.get(c.token).playbook);
      else if (Array.isArray(c.patchOps)) {
        try { pb = buildPatched(c.patchOps, { accountId: c.accountId }).playbook; } catch (_) { pb = null; }
      }
      if (!pb) continue;
      resolved.push({ id: c.id || c.proposalId || `cand_${i + 1}`, label: c.label || pb.name, rationale: c.rationale || '', playbook: pb });
    }
    return rankCandidateProposals(resolved, {
      simulatePlaybook: (p) => runSim(p),
      accountPool: a.includeSquadCoverage === false ? null : (ctx.accountPool || null),
      rosterModule: ctx.rosterModule || null,
      getOperatorPrimitives: getPrimsForChar,
      maxProbedActions: a.maxProbedActions != null ? a.maxProbedActions : 8,
      skipFrameSlack: Boolean(a.skipFrameSlack),
    });
  }

  function getCurrentPlaybookState() {
    const pb = currentPlaybook();
    const res = runCurrent();
    return {
      playbookId: pb.id || null,
      name: pb.name || null,
      token: hashPlaybook(pb),
      operators: (pb.operators || []).map((o) => ({ unit: o.unitId, char: o.charId || o.presetId || (o.stats && o.stats.charId), build: o.build || null, tile: o.tile })),
      actionCount: (pb.actions || []).length,
      actions: (pb.actions || []).slice(0, 40).map((x) => ({ id: x.id, unit: x.unitId, act: x.action, kind: (x.intent && x.intent.kind) || 'FIXED_FRAME', f: x.intent && x.intent.frame })),
      objectives: { kills: ((pb.objectives || {}).kills || []).length, controlWindows: ((pb.objectives || {}).controlWindows || []).length },
      lastSim: { passed: res.passed, totalFrames: res.totalFrames, errors: res.violations.filter((v) => v.severity === 'error').length, gaps: res.controlGaps.length, immune: res.immuneConflicts.length, metrics: res.metrics }
    };
  }

  function buildPatched(patchOps, opts) {
    const o = opts || {};
    const patched = applyPatchOps(currentPlaybook(), patchOps || []);
    const { playbook, gaps } = applyAccount(patched, ctx.accountPool, o.accountId);
    return { playbook, gaps };
  }

  function simulatePlaybookPatch(patchOps, opts) {
    let built;
    try { built = buildPatched(patchOps, opts); } catch (err) { return { ok: false, passed: false, error: String(err.message || err) }; }
    const res = runSim(built.playbook);
    const token = hashPlaybook(built.playbook);
    const out = compactResult(res, token);
    out.ok = true;
    if (built.gaps.length) { out.passed = false; out.accountGaps = built.gaps; }
    if (out.passed) {
      verified.set(token, { playbook: built.playbook, metrics: res.metrics });
      if (opts && opts.evaluateStability) {
        const stab = evaluatePlaybookStability(built.playbook, {
          simulatePlaybook: (p) => runSim(p),
          baseResult: res,
          accountPool: ctx.accountPool || null,
          rosterModule: ctx.rosterModule || null,
          getOperatorPrimitives: getPrimsForChar,
          maxProbedActions: 8,
        });
        out.stability = {
          firstClearScore: stab.firstClearScore,
          grade: stab.grade,
          summaryZh: stab.summaryZh,
          deadWindow1fCount: stab.frameSlack ? stab.frameSlack.deadWindow1f.length : 0,
          rngRiskCount: stab.rng ? stab.rng.risks.length : 0,
          directReadyAccounts: stab.squadCoverage ? stab.squadCoverage.directReady : null,
        };
      }
    }
    return out;
  }

  function submitVerifiedProposal(planJson, rationale) {
    const plan = planJson || {};
    if (!rationale || typeof rationale !== 'string' || !rationale.trim()) return { accepted: false, reason: 'MISSING_RATIONALE' };
    let pb;
    try {
      if (plan.playbook) pb = clone(plan.playbook);
      else if (plan.patchOps) pb = buildPatched(plan.patchOps, { accountId: plan.accountId }).playbook;
      else if (plan.token && verified.has(plan.token)) pb = clone(verified.get(plan.token).playbook);
      else if (plan.accountId) pb = buildPatched([], { accountId: plan.accountId }).playbook;
      else return { accepted: false, reason: 'UNVERIFIED', detail: 'plan must reference a passing simulatePlaybookPatch result' };
    } catch (err) {
      return { accepted: false, reason: 'INVALID_PLAN', detail: String(err.message || err) };
    }
    const token = hashPlaybook(pb);
    if (!verified.has(token)) return { accepted: false, reason: 'UNVERIFIED', token, detail: 'run simulatePlaybookPatch first; only engine-verified plans are accepted' };
    const res = runSim(pb);
    if (!res.passed) return { accepted: false, reason: 'FAILED_VERIFICATION', token, result: compactResult(res, token) };
    const stab = evaluatePlaybookStability(pb, {
      simulatePlaybook: (p) => runSim(p),
      baseResult: res,
      accountPool: ctx.accountPool || null,
      rosterModule: ctx.rosterModule || null,
      getOperatorPrimitives: getPrimsForChar,
      maxProbedActions: 8,
      skipFrameSlack: Boolean(plan.skipFrameSlack),
    });
    const proposal = {
      proposalId: `P-${token}`,
      token,
      rationale: rationale.trim().slice(0, 2000),
      accountId: plan.accountId || null,
      metrics: res.metrics,
      totalFrames: res.totalFrames,
      submittedAt: new Date().toISOString(),
      submittedAtFrame0: formatClock(0),
      stability: {
        firstClearScore: stab.firstClearScore,
        grade: stab.grade,
        summaryZh: stab.summaryZh,
        breakdown: stab.breakdown,
        deadWindow1fCount: stab.frameSlack ? stab.frameSlack.deadWindow1f.length : 0,
        rngRiskCount: stab.rng ? stab.rng.risks.length : 0,
        squadCoverage: stab.squadCoverage,
      },
      playbook: pb,
    };
    if (Array.isArray(ctx.proposals)) ctx.proposals.push(proposal);
    if (typeof ctx.onProposal === 'function') ctx.onProposal(proposal);
    return {
      accepted: true,
      proposalId: proposal.proposalId,
      token,
      metrics: res.metrics,
      stability: proposal.stability,
      elapsedMs: Math.round(res.elapsedMs * 1000) / 1000,
    };
  }

  void FPS;
  return {
    getBattlefieldSnapshot,
    inspectWaveOrRoute,
    queryCounterOperators,
    getOperatorPrimitives,
    getCurrentPlaybookState,
    simulatePlaybookPatch,
    evaluatePlaybookStability: evaluateStability,
    rankCandidateProposals: rankProposals,
    submitVerifiedProposal
  };
}

module.exports = { createTacticalSandboxBridge, applyPatchOps, hashPlaybook, stableStringify };
