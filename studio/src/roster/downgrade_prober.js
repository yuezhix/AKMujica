'use strict';
/**
 * Dual-layer downgrade prober (双层压配探底).
 *
 * Layer 1 (OAT individual hard floor): for each squad operator, with every
 *   teammate kept at baseline/max, walk potential 6->1, moduleLevel 3->0,
 *   skillLevel 10->7 and level 90->60->40->1 and record the lowest value that
 *   still passes the full simulation WITHOUT inverting deploy order.
 *   Also: deploy-order inversion (aggro flip) detector and the vanguard pooled
 *   DP budget (joint cost increments across all PIONEER operators).
 *
 * Layer 2 (sequential joint safe baseline): progressively lock downgrades in
 *   priority order tool -> vanguard -> support -> sub_dps -> main_dps, running
 *   the full simulation at every step so the final builds are simultaneously
 *   viable with zero aggro inversion.
 *
 * `simulatePlaybook` is dependency-injected (`options.simulatePlaybook`),
 * defaulting to a lazy `require('../sim').simulatePlaybook`.
 */

const MAX_BUILD = Object.freeze({ elite: 2, level: 90, potential: 6, trust: 200, skillIndex: 1, skillLevel: 10, moduleId: null, moduleLevel: 3 });

const FIELD_LADDERS = Object.freeze({
  potential: Object.freeze([6, 5, 4, 3, 2, 1]),
  moduleLevel: Object.freeze([3, 2, 1, 0]),
  skillLevel: Object.freeze([10, 9, 8, 7]),
  level: Object.freeze([90, 60, 40, 1])
});
const PROBE_FIELDS = Object.freeze(['potential', 'moduleLevel', 'skillLevel', 'level']);

const PROFESSION_BITS = Object.freeze({ PIONEER: 1, WARRIOR: 2, TANK: 4, SNIPER: 8, CASTER: 16, MEDIC: 32, SUPPORT: 64, SPECIAL: 128, TOKEN: 512 });
const PROFESSION_ALIASES = Object.freeze({
  VANGUARD: 'PIONEER', 先锋: 'PIONEER', GUARD: 'WARRIOR', 近卫: 'WARRIOR', DEFENDER: 'TANK', 重装: 'TANK',
  狙击: 'SNIPER', 术师: 'CASTER', 医疗: 'MEDIC', 辅助: 'SUPPORT', SPECIALIST: 'SPECIAL', 特种: 'SPECIAL'
});

const ROLE_ORDER = Object.freeze(['tool', 'vanguard', 'support', 'sub_dps', 'main_dps']);
const ROLE_PRIORITY = Object.freeze({ tool: 0, vanguard: 1, support: 2, sub_dps: 3, main_dps: 4 });
const ROLE_ALIASES = Object.freeze({
  tool: 'tool', specialist: 'tool', utility: 'tool', 工具人: 'tool',
  vanguard: 'vanguard', pioneer: 'vanguard', 先锋: 'vanguard',
  support: 'support', medic: 'support', healer: 'support', buffer: 'support', tank: 'support', defender: 'support', 辅助: 'support', 拐: 'support',
  sub_dps: 'sub_dps', subdps: 'sub_dps', sub: 'sub_dps', 副c: 'sub_dps',
  main_dps: 'main_dps', maindps: 'main_dps', main: 'main_dps', carry: 'main_dps', 主c: 'main_dps'
});

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function nowMs() { return Number(process.hrtime.bigint()) / 1e6; }

function normalizeProfession(p) {
  if (typeof p === 'number') {
    for (const [name, bit] of Object.entries(PROFESSION_BITS)) if (p & bit) return name;
    return null;
  }
  if (typeof p !== 'string' || !p) return null;
  const up = p.trim().toUpperCase();
  if (PROFESSION_BITS[up]) return up;
  return PROFESSION_ALIASES[up] || PROFESSION_ALIASES[p.trim()] || up;
}

function normalizeRole(r) {
  if (typeof r !== 'string' || !r) return null;
  const k = r.trim().toLowerCase();
  return ROLE_ALIASES[k] || ROLE_ALIASES[r.trim()] || null;
}

function inferRole(profession) {
  switch (profession) {
    case 'SPECIAL': return 'tool';
    case 'PIONEER': return 'vanguard';
    case 'SUPPORT': case 'MEDIC': case 'TANK': return 'support';
    default: return 'sub_dps';
  }
}

let cachedSim = null;
function resolveSimulate(options) {
  if (options && typeof options.simulatePlaybook === 'function') return options.simulatePlaybook;
  if (!cachedSim) {
    // Lazy: studio/src/sim is built in parallel; only required when no override is injected.
    // eslint-disable-next-line global-require
    cachedSim = require('../sim').simulatePlaybook;
    if (typeof cachedSim !== 'function') throw new Error('../sim 未导出 simulatePlaybook');
  }
  return cachedSim;
}

/** Read the squad from a playbook into normalized slots with max/baseline builds. */
function getSquad(playbook, options = {}) {
  const list = (playbook && (playbook.squad || playbook.operators || playbook.roster)) || [];
  const roleOverrides = options.roleOverrides || {};
  const mainDps = new Set([].concat((playbook && playbook.mainDps) || [], options.mainDps || []));
  return list.map((raw, index) => {
    const e = typeof raw === 'string' ? { charId: raw } : raw;
    const charId = e.charId || (e.build && e.build.charId);
    if (!charId) throw new Error(`playbook.squad[${index}] 缺少 charId`);
    const profession = normalizeProfession(e.profession != null ? e.profession : e.professionMask);
    const role = normalizeRole(roleOverrides[charId]) || normalizeRole(e.role) || (mainDps.has(charId) ? 'main_dps' : inferRole(profession));
    const src = Object.assign({}, e.baseline || {}, e.build || {});
    const skillIndex = src.skillIndex || e.skillIndex || MAX_BUILD.skillIndex;
    const moduleId = src.moduleId !== undefined ? src.moduleId : (e.moduleId !== undefined ? e.moduleId : null);
    const baseline = Object.assign({}, MAX_BUILD, { moduleLevel: moduleId ? MAX_BUILD.moduleLevel : 0 }, src, { charId, skillIndex, moduleId });
    if (!moduleId) baseline.moduleLevel = 0;
    return { charId, index, profession, role, priority: ROLE_PRIORITY[role], slot: { skillIndex, moduleId }, baseline };
  });
}

function buildsKey(builds, costDelta) {
  const ids = Object.keys(builds).sort();
  let k = '';
  for (const id of ids) {
    const b = builds[id];
    k += `${id}:${b.elite},${b.level},${b.potential},${b.trust},${b.skillIndex},${b.skillLevel},${b.moduleId},${b.moduleLevel};`;
  }
  if (costDelta) for (const id of Object.keys(costDelta).sort()) if (costDelta[id]) k += `Δ${id}=${costDelta[id]};`;
  return k;
}

/** Memoizing simulation runner shared by prober and matcher. */
function createSimRunner(playbook, simulate, simOptions = {}) {
  const cache = new Map();
  const stats = { sims: 0, cacheHits: 0, simMs: 0 };
  function run(buildsByCharId, costDeltaByCharId) {
    const key = buildsKey(buildsByCharId, costDeltaByCharId);
    const hit = cache.get(key);
    if (hit) { stats.cacheHits++; return hit; }
    const t0 = nowMs();
    const opts = Object.assign({}, simOptions, { overridesByCharId: buildsByCharId });
    if (costDeltaByCharId) opts.costDeltaByCharId = costDeltaByCharId;
    let res;
    try {
      res = simulate(playbook, opts) || { passed: false, violations: [{ code: 'SIM_RETURNED_NOTHING' }] };
    } catch (err) {
      res = { passed: false, deployOrder: [], violations: [{ code: 'SIM_THREW', message: err.message }], metrics: {} };
    }
    stats.sims++;
    stats.simMs += nowMs() - t0;
    cache.set(key, res);
    return res;
  }
  return { run, stats, cache };
}

/**
 * Compare deploy sequences. Operator A deploying before B in baseline but after
 * B in the candidate is an inversion (enemy ranged aggro flips to the
 * later-deployed unit). Repeat deployments are compared as `charId#n`.
 */
function detectDeployOrderInversion(baseDeployOrder, candidateDeployOrder) {
  const rank = (order) => {
    const sorted = (Array.isArray(order) ? order : [])
      .filter((d) => d && d.charId != null)
      .map((d, i) => ({ d, i }))
      .sort((a, b) => (a.d.frame - b.d.frame) || ((a.d.deployIndex ?? a.i) - (b.d.deployIndex ?? b.i)) || (a.i - b.i));
    const counts = {}; const out = new Map();
    sorted.forEach(({ d }, pos) => {
      counts[d.charId] = (counts[d.charId] || 0) + 1;
      out.set(`${d.charId}#${counts[d.charId]}`, { pos, frame: d.frame, charId: d.charId });
    });
    return out;
  };
  const base = rank(baseDeployOrder);
  const cand = rank(candidateDeployOrder);
  const keys = [...base.keys()].filter((k) => cand.has(k)).sort((a, b) => base.get(a).pos - base.get(b).pos);
  const inversions = [];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const a = keys[i]; const b = keys[j];
      if (cand.get(a).pos > cand.get(b).pos) {
        inversions.push({
          before: base.get(a).charId,
          after: base.get(b).charId,
          beforeKey: a,
          afterKey: b,
          baseFrames: [base.get(a).frame, base.get(b).frame],
          candidateFrames: [cand.get(a).frame, cand.get(b).frame]
        });
      }
    }
  }
  const missing = [...base.keys()].filter((k) => !cand.has(k));
  return { inverted: inversions.length > 0, inversions, missing };
}

function cloneBuilds(builds) {
  const out = {};
  for (const [k, v] of Object.entries(builds)) out[k] = Object.assign({}, v);
  return out;
}

function ladderBelow(field, current, floor = -Infinity, ladders = FIELD_LADDERS) {
  return (ladders[field] || []).filter((v) => v < current && v >= floor);
}

/**
 * Find the lowest safe value in a descending ladder `values` (all below the
 * current value). `test(v)` -> { viable }.
 * - 'linear': walk down, stop at the first unsafe value (most conservative).
 * - 'fast' (default): try the minimum first (1 sim when the field is free),
 *   otherwise binary-search the safe prefix (monotonic assumption).
 * Returns the index of the last safe value, or -1.
 */
function searchFloor(values, test, strategy) {
  if (!values.length) return -1;
  if (strategy === 'linear') {
    let ans = -1;
    for (let i = 0; i < values.length; i++) { if (!test(values[i]).viable) break; ans = i; }
    return ans;
  }
  const last = values.length - 1;
  if (test(values[last]).viable) return last;
  let lo = 0; let hi = last - 1; let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (test(values[mid]).viable) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function evaluate(runner, baseRes, builds, costDelta) {
  const res = runner.run(builds, costDelta);
  const inv = detectDeployOrderInversion(baseRes.deployOrder, res.deployOrder);
  return { res, inv, viable: !!res.passed && !inv.inverted };
}

function inversionAlert(charId, field, value, inv, layer) {
  return {
    level: 'red',
    code: 'DEPLOY_ORDER_INVERSION',
    layer,
    charId,
    field,
    value,
    message: `${charId} ${field}=${value} 使部署顺序翻转（${inv.inversions.map((x) => `${x.before}→${x.after}`).join('、')}），敌方远程仇恨可能转移，判定不安全`,
    inversions: inv.inversions
  };
}

/**
 * Probe downgrade floors for a playbook.
 * @param {object} playbook
 * @param {object} [options] { simulatePlaybook, simOptions, layers:[1,2], fields, ladders, roleOverrides, maxExtraDp }
 */
function probeDowngrades(playbook, options = {}) {
  const t0 = nowMs();
  const simulate = resolveSimulate(options);
  const runner = options.runner || createSimRunner(playbook, simulate, options.simOptions);
  const layers = new Set(options.layers || [1, 2]);
  const fields = options.fields || PROBE_FIELDS;
  const ladders = Object.assign({}, FIELD_LADDERS, options.ladders || {});
  const strategy = options.search || 'fast';
  const squad = getSquad(playbook, options);
  const baseBuilds = {};
  for (const s of squad) baseBuilds[s.charId] = Object.assign({}, s.baseline);

  const baseRes = runner.run(baseBuilds);
  const alerts = [];
  const result = {
    baseline: { passed: !!baseRes.passed, deployOrder: baseRes.deployOrder || [], metrics: baseRes.metrics || {}, builds: cloneBuilds(baseBuilds) },
    squad: squad.map((s) => ({ charId: s.charId, profession: s.profession, role: s.role, priority: s.priority, slot: s.slot })),
    layer1: null,
    layer2: null,
    alerts,
    stats: null
  };
  if (!baseRes.passed) {
    alerts.push({ level: 'red', code: 'BASELINE_FAILED', message: '满配基线仿真未通过，无法探底', violations: baseRes.violations || [] });
    result.stats = Object.assign({}, runner.stats, { elapsedMs: nowMs() - t0 });
    return result;
  }

  // ---------------- Layer 1: OAT individual hard floor ----------------
  const perOperator = {};
  const hardFloors = {};
  const l1Alerts = [];
  for (const s of squad) {
    const floors = {}; const trials = {};
    let aggroFlipped = false;
    for (const field of fields) {
      const start = s.baseline[field];
      floors[field] = start;
      trials[field] = [];
      if (field === 'moduleLevel' && !s.baseline.moduleId) { floors[field] = 0; continue; }
      const values = ladderBelow(field, start, -Infinity, ladders);
      const idx = searchFloor(values, (v) => {
        const builds = cloneBuilds(baseBuilds);
        builds[s.charId][field] = v;
        const ev = evaluate(runner, baseRes, builds);
        const trial = { value: v, passed: !!ev.res.passed, aggroFlipped: ev.inv.inverted, safe: ev.viable };
        if (ev.inv.inverted) { trial.inversions = ev.inv.inversions; aggroFlipped = true; }
        trials[field].push(trial);
        if (ev.inv.inverted && ev.res.passed) l1Alerts.push(inversionAlert(s.charId, field, v, ev.inv, 1));
        return ev;
      }, strategy);
      if (idx >= 0) floors[field] = values[idx];
      trials[field].sort((a, b) => b.value - a.value);
    }
    perOperator[s.charId] = { role: s.role, profession: s.profession, floors, trials, aggroFlipped };
    hardFloors[s.charId] = floors;
  }
  const hardLockedPotentials = squad
    .filter((s) => hardFloors[s.charId].potential > 1)
    .map((s) => ({ charId: s.charId, minPotential: hardFloors[s.charId].potential, role: s.role }));

  // ---------------- Vanguard pooled DP budget ----------------
  const vanguards = squad.filter((s) => s.profession === 'PIONEER');
  let vanguardPool = null;
  if (vanguards.length) {
    const individualFloors = {};
    for (const v of vanguards) individualFloors[v.charId] = hardFloors[v.charId].potential;
    // Joint potential descent: all vanguards lowered together.
    let jointPotentialFloor = Math.max(...vanguards.map((v) => v.baseline.potential));
    const jointTrials = [];
    const jointValues = ladders.potential.filter((x) => x < jointPotentialFloor);
    const jIdx = searchFloor(jointValues, (p) => {
      const builds = cloneBuilds(baseBuilds);
      for (const v of vanguards) builds[v.charId].potential = Math.min(v.baseline.potential, p);
      const ev = evaluate(runner, baseRes, builds);
      jointTrials.push({ potential: p, passed: !!ev.res.passed, aggroFlipped: ev.inv.inverted, safe: ev.viable });
      if (ev.inv.inverted && ev.res.passed) l1Alerts.push(inversionAlert(vanguards.map((v) => v.charId).join('+'), 'potential', p, ev.inv, 1));
      return ev;
    }, strategy);
    if (jIdx >= 0) jointPotentialFloor = jointValues[jIdx];
    jointTrials.sort((a, b) => b.potential - a.potential);
    // Joint extra-DP increments distributed round-robin across vanguards.
    const maxExtraDp = options.maxExtraDp != null ? options.maxExtraDp : 12;
    let maxExtraDpTolerated = 0; let costDeltaHonored = null;
    const costTrials = [];
    for (let k = 1; k <= maxExtraDp; k++) {
      const delta = {};
      for (let i = 0; i < k; i++) { const id = vanguards[i % vanguards.length].charId; delta[id] = (delta[id] || 0) + 1; }
      const { res, inv, viable } = evaluate(runner, baseRes, baseBuilds, delta);
      if (costDeltaHonored === null) {
        costDeltaHonored = JSON.stringify(res.deployOrder || []) !== JSON.stringify(baseRes.deployOrder || [])
          || JSON.stringify(res.metrics || {}) !== JSON.stringify(baseRes.metrics || {}) || !res.passed;
        if (!costDeltaHonored) break;
      }
      costTrials.push({ extraDp: k, distribution: delta, passed: !!res.passed, aggroFlipped: inv.inverted, safe: viable });
      if (!viable) break;
      maxExtraDpTolerated = k;
    }
    const surplusMetric = baseRes.metrics && typeof baseRes.metrics.vanguardDpSurplus === 'number' ? baseRes.metrics.vanguardDpSurplus : null;
    const pooledExtraDpBudget = costDeltaHonored ? maxExtraDpTolerated : (surplusMetric != null ? surplusMetric : null);
    const maxIndividual = Math.max(...Object.values(individualFloors));
    const coupledCollapse = jointPotentialFloor > maxIndividual;
    vanguardPool = {
      vanguards: vanguards.map((v) => v.charId),
      individualFloors,
      jointPotentialFloor,
      jointTrials,
      pooledExtraDpBudget,
      method: costDeltaHonored ? 'costDelta-search' : (surplusMetric != null ? 'metrics.vanguardDpSurplus' : 'unavailable'),
      costTrials,
      surplusMetric,
      coupledCollapse
    };
    if (coupledCollapse) {
      l1Alerts.push({
        level: 'red',
        code: 'VANGUARD_POOLED_DP_COLLAPSE',
        layer: 1,
        charId: vanguards.map((v) => v.charId).join('+'),
        message: `先锋组单独降潜均可（下界 ${maxIndividual}），但同时降潜须 ≥ ${jointPotentialFloor} 潜，否则联合断费`,
        jointPotentialFloor,
        individualFloors,
        pooledExtraDpBudget
      });
    }
  }
  alerts.push(...l1Alerts);
  result.layer1 = { perOperator, hardFloors, hardLockedPotentials, vanguardPool, alerts: l1Alerts };

  // ---------------- Layer 2: sequential joint safe baseline ----------------
  if (layers.has(2)) {
    const order = squad.slice().sort((a, b) => (a.priority - b.priority) || (a.index - b.index));
    let locked = cloneBuilds(baseBuilds);
    const steps = []; const l2Alerts = [];
    for (const s of order) {
      for (const field of fields) {
        if (field === 'moduleLevel' && !s.baseline.moduleId) continue;
        const floor = hardFloors[s.charId][field];
        const from = locked[s.charId][field];
        const values = ladderBelow(field, from, floor, ladders);
        const fieldSteps = [];
        const idx = searchFloor(values, (v) => {
          const cand = cloneBuilds(locked);
          cand[s.charId][field] = v;
          const ev = evaluate(runner, baseRes, cand);
          fieldSteps.push({ charId: s.charId, role: s.role, field, from, to: v, passed: !!ev.res.passed, aggroFlipped: ev.inv.inverted, accepted: false, safe: ev.viable });
          if (ev.inv.inverted && ev.res.passed) l2Alerts.push(inversionAlert(s.charId, field, v, ev.inv, 2));
          return ev;
        }, strategy);
        if (idx >= 0) {
          locked = cloneBuilds(locked);
          locked[s.charId][field] = values[idx];
          for (const st of fieldSteps) if (st.to === values[idx]) st.accepted = true;
        }
        fieldSteps.sort((a, b) => b.to - a.to);
        steps.push(...fieldSteps);
      }
    }
    // Vanguard pool sanity: if vanguards would be jointly below their pooled floor the step sim already rejected it.
    const final = evaluate(runner, baseRes, locked);
    alerts.push(...l2Alerts);
    result.layer2 = {
      order: order.map((s) => ({ charId: s.charId, role: s.role })),
      steps,
      jointSafeBuilds: locked,
      jointVerified: final.viable,
      finalMetrics: final.res.metrics || {},
      alerts: l2Alerts
    };
  }

  result.stats = Object.assign({}, runner.stats, { elapsedMs: nowMs() - t0 });
  return result;
}

module.exports = {
  MAX_BUILD,
  FIELD_LADDERS,
  PROBE_FIELDS,
  PROFESSION_BITS,
  ROLE_ORDER,
  ROLE_PRIORITY,
  normalizeProfession,
  normalizeRole,
  inferRole,
  resolveSimulate,
  getSquad,
  createSimRunner,
  detectDeployOrderInversion,
  probeDowngrades,
  searchFloor,
  cloneBuilds
};
