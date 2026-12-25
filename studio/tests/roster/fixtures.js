'use strict';
/**
 * Test fixtures for the roster layer: a deterministic mock `simulatePlaybook`
 * honouring the shared SimResult contract, a 12-operator benchmark playbook,
 * and raw Skland / MAA payload builders.
 */

const MAX = { elite: 2, level: 90, potential: 6, trust: 200, skillLevel: 10, moduleLevel: 3 };

/**
 * scenario.ops[charId] = { baseCost, potCost:{[pot]:extra}, intent:'ASAP_ON_DP'|'FIXED_FRAME', frame, deadline, req:{field:min} }
 * scenario.order = ASAP deploy queue order.
 */
function createMockSim(scenario, { honorCostDelta = true } = {}) {
  const calls = { count: 0 };
  function simulatePlaybook(playbook, options = {}) {
    calls.count++;
    const t0 = process.hrtime.bigint();
    const ov = options.overridesByCharId || {};
    const cd = honorCostDelta ? (options.costDeltaByCharId || {}) : {};
    const violations = [];
    const builds = {};
    for (const s of playbook.squad) {
      builds[s.charId] = Object.assign({ charId: s.charId }, MAX, { skillIndex: s.skillIndex || 1, moduleId: s.moduleId || null }, ov[s.charId] || {});
    }
    for (const [id, op] of Object.entries(scenario.ops)) {
      const b = builds[id];
      if (!b) continue;
      for (const [field, min] of Object.entries(op.req || {})) {
        if (b[field] < min) violations.push({ code: `INSUFFICIENT_${field.toUpperCase()}`, charId: id, have: b[field], need: min });
      }
    }
    const cost = (id) => {
      const op = scenario.ops[id];
      const pot = builds[id] ? builds[id].potential : 6;
      return op.baseCost + ((op.potCost && op.potCost[pot]) || 0) + (cd[id] || 0);
    };
    const costs = {};
    for (const id of Object.keys(scenario.ops)) costs[id] = cost(id);
    const queue = scenario.order.filter((id) => scenario.ops[id].intent === 'ASAP_ON_DP');
    const fixed = Object.keys(scenario.ops).filter((id) => scenario.ops[id].intent === 'FIXED_FRAME')
      .sort((a, b) => scenario.ops[a].frame - scenario.ops[b].frame);
    const deployOrder = []; const deployed = {};
    let dp = scenario.initialDp; let minDp = dp;
    const total = scenario.totalFrames || 3600;
    const dpCurve = [{ frame: 0, dp }];
    let qi = 0; let remainingFixed = fixed.length;
    // Event-driven: DP +1 every 30 frames (cap 99); jump between interesting frames.
    const frameWhenAffordable = (f, c) => (dp >= c ? f : (Math.floor(f / 30) + (c - dp)) * 30);
    let f = 0;
    while (f <= total) {
      for (const id of fixed) {
        if (deployed[id] == null && scenario.ops[id].frame <= f && dp >= costs[id]) {
          dp -= costs[id]; deployed[id] = f; remainingFixed--; deployOrder.push({ charId: id, deployIndex: deployOrder.length, frame: f });
        }
      }
      while (qi < queue.length && dp >= costs[queue[qi]]) {
        const id = queue[qi++];
        dp -= costs[id]; deployed[id] = f; deployOrder.push({ charId: id, deployIndex: deployOrder.length, frame: f });
      }
      minDp = Math.min(minDp, dp);
      if (qi >= queue.length && remainingFixed === 0) break;
      let next = Infinity;
      if (qi < queue.length) next = Math.min(next, frameWhenAffordable(f, costs[queue[qi]]));
      for (const id of fixed) {
        if (deployed[id] != null) continue;
        next = Math.min(next, Math.max(scenario.ops[id].frame, frameWhenAffordable(f, costs[id])));
      }
      if (next <= f) next = f + 1;
      const gained = Math.floor(next / 30) - Math.floor(f / 30);
      dp = Math.min(99, dp + gained);
      f = next;
      dpCurve.push({ frame: f, dp });
    }
    let surplus = null;
    for (const [id, op] of Object.entries(scenario.ops)) {
      if (op.deadline == null) continue;
      const fr = deployed[id];
      if (fr == null || fr > op.deadline) violations.push({ code: 'DP_DEADLINE_MISSED', charId: id, frame: fr == null ? null : fr, deadline: op.deadline });
      const s = fr == null ? -99 : Math.floor((op.deadline - fr) / 30);
      surplus = surplus == null ? s : Math.min(surplus, s);
    }
    const passed = violations.length === 0;
    return {
      passed,
      elapsedMs: Number(process.hrtime.bigint() - t0) / 1e6,
      totalFrames: total,
      compiledTimeline: [],
      deployOrder,
      dpCurve,
      controlGaps: [],
      immuneConflicts: [],
      violations,
      metrics: { minDpMargin: minDp, vanguardDpSurplus: surplus, killMargins: {}, maxControlGapFrames: 0 },
      failureFrameSnapshot: passed ? null : { frame: violations[0].frame || 0, violation: violations[0] }
    };
  }
  simulatePlaybook.calls = calls;
  return simulatePlaybook;
}

// ---------------------------------------------------------------------------
// Benchmark squad (12 operators)
// ---------------------------------------------------------------------------
const VANGUARD_POT_COST = { 1: 2, 2: 1, 3: 1 };

const BENCH_PLAYBOOK = {
  id: 'bench_799_C',
  name: '#5-799-C 基准轴',
  squad: [
    { charId: 'char_t1_tool', profession: 'SPECIAL', skillIndex: 1 },
    { charId: 'char_v1', profession: 'PIONEER', skillIndex: 1 },
    { charId: 'char_v2', profession: 'PIONEER', skillIndex: 1 },
    { charId: 'char_d1_main', profession: 'CASTER', role: 'main_dps', skillIndex: 3, moduleId: 'uniequip_002_d1' },
    { charId: 'char_s1', profession: 'SUPPORT', skillIndex: 2 },
    { charId: 'char_m1', profession: 'MEDIC', skillIndex: 1 },
    { charId: 'char_d2', profession: 'SNIPER', skillIndex: 1, moduleId: 'uniequip_003_d2' },
    { charId: 'char_x1', profession: 'WARRIOR', skillIndex: 1 },
    { charId: 'char_x2', profession: 'TANK', skillIndex: 1 },
    { charId: 'char_x3', profession: 'WARRIOR', skillIndex: 1 },
    { charId: 'char_x4', profession: 'SNIPER', skillIndex: 1 },
    { charId: 'char_x5', profession: 'CASTER', skillIndex: 1 }
  ]
};

const BENCH_SCENARIO = {
  initialDp: 10,
  totalFrames: 3600,
  order: ['char_v1', 'char_v2', 'char_d1_main'],
  ops: {
    char_t1_tool: { baseCost: 0, intent: 'FIXED_FRAME', frame: 1500, req: { potential: 5 } },
    char_v1: { baseCost: 10, potCost: VANGUARD_POT_COST, intent: 'ASAP_ON_DP' },
    char_v2: { baseCost: 10, potCost: VANGUARD_POT_COST, intent: 'ASAP_ON_DP' },
    char_d1_main: { baseCost: 20, intent: 'ASAP_ON_DP', deadline: 990, req: { potential: 3, skillLevel: 10, moduleLevel: 2, level: 90 } },
    char_s1: { baseCost: 0, intent: 'FIXED_FRAME', frame: 1600, req: { skillLevel: 9 } },
    char_m1: { baseCost: 0, intent: 'FIXED_FRAME', frame: 1700 },
    char_d2: { baseCost: 0, intent: 'FIXED_FRAME', frame: 1800, req: { skillLevel: 8, level: 60 } },
    char_x1: { baseCost: 0, intent: 'FIXED_FRAME', frame: 1900 },
    char_x2: { baseCost: 0, intent: 'FIXED_FRAME', frame: 2000 },
    char_x3: { baseCost: 0, intent: 'FIXED_FRAME', frame: 2100 },
    char_x4: { baseCost: 0, intent: 'FIXED_FRAME', frame: 2200 },
    char_x5: { baseCost: 0, intent: 'FIXED_FRAME', frame: 2300 }
  }
};

// Deploy-order inversion scenario: A (ASAP) normally lands before B (fixed 200f).
const INVERSION_PLAYBOOK = {
  id: 'inversion',
  squad: [
    { charId: 'char_a_sniper', profession: 'SNIPER', skillIndex: 1 },
    { charId: 'char_b_tank', profession: 'TANK', skillIndex: 1 }
  ]
};
const INVERSION_SCENARIO = {
  initialDp: 10,
  totalFrames: 1200,
  order: ['char_a_sniper'],
  ops: {
    char_a_sniper: { baseCost: 14, potCost: { 1: 4, 2: 3, 3: 2, 4: 1 }, intent: 'ASAP_ON_DP' },
    char_b_tank: { baseCost: 0, intent: 'FIXED_FRAME', frame: 200 }
  }
};

// ---------------------------------------------------------------------------
// Raw account payload builders
// ---------------------------------------------------------------------------
const SKILL_COUNT = 3;

/** Skland char from INTERNAL values (pot 1..6, skill levels 1..10). */
function sklandChar(charId, o = {}) {
  const pot = o.pot != null ? o.pot : 6;
  const elite = o.elite != null ? o.elite : 2;
  const levels = o.skills || [10, 10, 10];
  const main = Math.min(7, Math.max(...levels));
  const skills = [];
  for (let i = 0; i < SKILL_COUNT; i++) {
    const lvl = levels[i] != null ? levels[i] : main;
    skills.push({ id: `skchr_${charId.slice(5)}_${i + 1}`, specializeLevel: Math.max(0, lvl - 7) });
  }
  const equip = Object.entries(o.modules || {}).map(([id, level]) => ({ id, level }));
  return {
    charId,
    skinId: `${charId}#1`,
    level: o.level != null ? o.level : 90,
    evolvePhase: elite,
    potentialRank: pot - 1,
    mainSkillLvl: main,
    skills,
    equip,
    favorPercent: 200,
    defaultSkillId: skills[0].id,
    gainTime: 1700000000,
    defaultEquipId: equip.length ? equip[0].id : ''
  };
}

function sklandAccount(name, chars, uid = `1${String(name.length).padStart(3, '0')}${name.charCodeAt(0)}`) {
  return { code: 0, message: 'OK', data: { status: { uid, name, level: 120 }, chars, charInfoMap: {} } };
}

function maaOper(charId, o = {}) {
  return { id: charId, name: charId.slice(5), own: o.own !== false, elite: o.elite != null ? o.elite : 2, level: o.level != null ? o.level : 90, potential: o.pot != null ? o.pot : 6, rarity: 6 };
}

const DEFAULT_MODULES = { char_d1_main: { uniequip_001_d1: 1, uniequip_002_d1: 3 }, char_d2: { uniequip_003_d2: 3 } };

/** Full Skland box for the bench squad with per-op overrides `{ [charId]: opts | null(missing) }`. */
function benchSkland(name, overrides = {}) {
  const chars = [];
  for (const s of BENCH_PLAYBOOK.squad) {
    if (overrides[s.charId] === null) continue;
    chars.push(sklandChar(s.charId, Object.assign({ modules: DEFAULT_MODULES[s.charId] || {} }, overrides[s.charId] || {})));
  }
  return sklandAccount(name, chars);
}

function benchMaa(name, overrides = {}) {
  const opers = [];
  for (const s of BENCH_PLAYBOOK.squad) {
    if (overrides[s.charId] === null) { opers.push(maaOper(s.charId, { own: false })); continue; }
    opers.push(maaOper(s.charId, overrides[s.charId] || {}));
  }
  return { name, sourceFormat: 'maa', operators: opers };
}

module.exports = {
  MAX,
  createMockSim,
  BENCH_PLAYBOOK,
  BENCH_SCENARIO,
  INVERSION_PLAYBOOK,
  INVERSION_SCENARIO,
  sklandChar,
  sklandAccount,
  maaOper,
  benchSkland,
  benchMaa
};
