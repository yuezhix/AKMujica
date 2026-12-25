'use strict';
/**
 * First-Clear Stability / Frame-Slack / RNG-Risk / Guild Squad-Coverage Scorer.
 *
 * Evaluates a passing (or candidate) playbook for blind Crisis Contract first-clear
 * practicality and guild concurrency:
 *   1. Frame Slack (帧容错裕度): perturbs key manual actions earlier/later to measure
 *      each node's safe window width, flagging 1-frame dead windows & <5f tight pauses.
 *   2. RNG Penalty (随机性惩罚): aggregates `rngRisk` across all deployed operators'
 *      active primitives (probabilistic triggers, on-hit SP, random targeting).
 *   3. DP & SP Margin (费用与回转冗余): minDpMargin, vanguardDpSurplus, SP lead frames.
 *   4. Squad Coverage (团队并发开凹面积): links 50-account guild roster match + downgrade
 *      prober to measure how many accounts can run the strat concurrently.
 *
 * Also supports `rankCandidateProposals(candidates, opts)` to sort multiple verified
 * drafts by highest first-clear success rate and concurrent team coverage.
 *
 * Zero DOM / zero Electron.
 */

const { simulatePlaybook } = require('./forward_sim');
const PC = require('./primitive_catalog');

function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

const DEFAULT_OFFSETS = Object.freeze([1, 2, 5, 10, 15, 30]);

/**
 * Measure frame slack for one action by pinning its intent to `baseFrame + delta`
 * and running the fast 30 FPS forward simulator.
 */
function probeActionFrameSlack(pb, actionIndex, baseFrame, simFn, offsets) {
  const act = pb.actions[actionIndex];
  const testDelta = (delta) => {
    const targetF = baseFrame + delta;
    if (targetF < 0) return false;
    const copy = clone(pb);
    copy.actions[actionIndex] = Object.assign({}, copy.actions[actionIndex], {
      intent: { kind: 'FIXED_FRAME', frame: targetF },
    });
    const r = simFn(copy);
    return Boolean(r && r.passed);
  };

  let earlierSafe = 0;
  for (const step of offsets) {
    if (baseFrame - step < 0) break;
    if (testDelta(-step)) earlierSafe = step;
    else {
      // Binary refine between previous safe and failed step if gap > 1
      let lo = earlierSafe;
      let hi = step - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (baseFrame - mid >= 0 && testDelta(-mid)) lo = mid;
        else hi = mid - 1;
      }
      earlierSafe = lo;
      break;
    }
  }

  let laterSafe = 0;
  for (const step of offsets) {
    if (testDelta(step)) laterSafe = step;
    else {
      let lo = laterSafe;
      let hi = step - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (testDelta(mid)) lo = mid;
        else hi = mid - 1;
      }
      laterSafe = lo;
      break;
    }
  }

  return {
    actionId: act.id,
    unitId: act.unitId,
    action: act.action,
    intentKind: (act.intent && act.intent.kind) || 'FIXED_FRAME',
    baseFrame,
    earlierSafe,
    laterSafe,
    slackFrames: earlierSafe + laterSafe + 1,
    isDeadWindow1f: (earlierSafe + laterSafe + 1) <= 1,
    isTight: (earlierSafe + laterSafe + 1) < 5,
  };
}

/**
 * Detect clusters of consecutive actions (or auto-pause nodes) spaced < 5 frames apart.
 */
function detectDensePauseClusters(timeline, actions) {
  const actionById = new Map((actions || []).map((a) => [a.id, a]));
  const manualEvents = (timeline || [])
    .filter((e) => e.action === 'deploy' || e.action === 'skill' || e.action === 'retreat' || e.action === 'cancel_skill')
    .map((e) => ({
      frame: Number(e.frame || 0),
      actionId: e.actionId || null,
      unitId: e.unitId || null,
      action: e.action,
      autoPause: Boolean(e.actionId && actionById.get(e.actionId) && actionById.get(e.actionId).autoPause),
    }))
    .sort((a, b) => a.frame - b.frame);

  const clusters = [];
  for (let i = 1; i < manualEvents.length; i++) {
    const gap = manualEvents[i].frame - manualEvents[i - 1].frame;
    if (gap < 5) {
      clusters.push({
        fromFrame: manualEvents[i - 1].frame,
        toFrame: manualEvents[i].frame,
        gapFrames: gap,
        nodes: [manualEvents[i - 1].actionId || manualEvents[i - 1].unitId, manualEvents[i].actionId || manualEvents[i].unitId],
      });
    }
  }
  return clusters;
}

/**
 * Scan active operators & their primitives for RNG risks (probabilistic triggers,
 * on-hit SP charging, random targeting).
 */
function collectRngRisks(playbook, opts) {
  const risks = [];
  const seen = new Set();
  const getPrims = opts && typeof opts.getOperatorPrimitives === 'function' ? opts.getOperatorPrimitives : null;

  for (const op of (playbook.operators || [])) {
    const charId = op.charId || op.presetId || (op.stats && op.stats.charId) || op.unitId;
    const sIdx = Number((op.build && op.build.skillIndex) || op.skillIndex || 1);
    const spType = String((op.skill && op.skill.spType) || (op.stats && op.stats.spType) || '').toUpperCase();

    if (spType === 'INCREASE_WHEN_TAKEN_DAMAGE' || spType === '4') {
      const k = `${charId}|on_hit_sp`;
      if (!seen.has(k)) {
        seen.add(k);
        risks.push({
          unitId: op.unitId || charId,
          charId,
          kind: 'on_hit_sp',
          penalty: 8,
          noteZh: `${op.nameZh || charId} ${sIdx}技为受击回复技力（对敌方攻速/仇恨敏感）`,
        });
      }
    }

    const effects = [];
    if (op.skill && Array.isArray(op.skill.effects)) effects.push(...op.skill.effects);
    if (Array.isArray(op.talentEffects)) effects.push(...op.talentEffects);
    if (getPrims && charId) {
      const dbPrims = getPrims(charId) || [];
      for (const p of dbPrims) {
        if (p.scope === 'skill' && p.skillIndex !== sIdx) continue;
        effects.push(p);
      }
    }

    for (const rawEf of effects) {
      const ef = PC.normalizePrimitiveEffect(rawEf);
      if (!ef || !ef.rngRisk) continue;
      const k = `${charId}|${ef.rngRisk.kind}|${ef.primitive}`;
      if (seen.has(k)) continue;
      seen.add(k);
      let penalty = 5;
      if (ef.rngRisk.kind === 'prob') {
        const p = ef.rngRisk.prob != null ? ef.rngRisk.prob : 0.5;
        penalty = p < 0.35 ? 10 : (p < 0.7 ? 7 : 4);
      } else if (ef.rngRisk.kind === 'on_hit_sp') {
        penalty = 8;
      } else if (ef.rngRisk.kind === 'random_target') {
        penalty = 6;
      }
      risks.push({
        unitId: op.unitId || charId,
        charId,
        primitive: ef.primitive,
        primitiveZh: ef.primitiveZh,
        kind: ef.rngRisk.kind,
        prob: ef.rngRisk.prob,
        penalty,
        noteZh: `${op.nameZh || charId}（${ef.primitiveZh}）：${ef.rngRisk.noteZh}`,
      });
    }
  }
  const totalPenalty = Math.min(40, risks.reduce((s, r) => s + r.penalty, 0));
  return { risks, totalPenalty };
}

/**
 * Evaluate full First-Clear Stability & Guild Concurrency score for a playbook.
 *
 * opts: {
 *   simulatePlaybook?: (pb) => simRes,
 *   baseResult?: simRes,
 *   accountPool?: { accounts: [...] },
 *   rosterModule?: require('../roster'),
 *   probeReport?: existingProbe,
 *   getOperatorPrimitives?: (charId) => [...],
 *   maxProbedActions?: number (default 12),
 *   skipFrameSlack?: boolean,
 * }
 */
function evaluatePlaybookStability(playbook, opts) {
  const o = opts || {};
  const simFn = typeof o.simulatePlaybook === 'function' ? o.simulatePlaybook : simulatePlaybook;
  const baseRes = o.baseResult || simFn(playbook);

  if (!baseRes || !baseRes.passed) {
    return {
      passed: false,
      firstClearScore: 0,
      grade: 'F',
      summaryZh: '基准仿真未通过，无法计算首杀成轴率（请先修复违例或漏怪）',
      frameSlack: null,
      rng: collectRngRisks(playbook, o),
      economy: null,
      squadCoverage: null,
      violations: (baseRes && baseRes.violations) || [],
    };
  }

  // Map each actionId -> its actual compiled frame in the passing baseline
  const compiledFrameByAction = new Map();
  for (const ev of (baseRes.compiledTimeline || [])) {
    if (ev.actionId && !compiledFrameByAction.has(ev.actionId)) {
      compiledFrameByAction.set(ev.actionId, Number(ev.frame || 0));
    }
  }

  // 1. Frame Slack scan across key actions
  const maxProbe = Math.max(1, Math.min(24, Number(o.maxProbedActions != null ? o.maxProbedActions : 12)));
  const actions = Array.isArray(playbook.actions) ? playbook.actions : [];
  // Prioritize FIXED_FRAME / autoPause / skill / cancel_skill actions first
  const rankedIndices = actions
    .map((a, idx) => ({
      idx,
      a,
      baseFrame: compiledFrameByAction.get(a.id),
      prio: ((a.intent && a.intent.kind === 'FIXED_FRAME') ? 3 : 0)
        + (a.autoPause ? 2 : 0)
        + (a.action === 'skill' || a.action === 'cancel_skill' ? 1 : 0),
    }))
    .filter((x) => x.baseFrame != null)
    .sort((x, y) => (y.prio - x.prio) || (x.idx - y.idx))
    .slice(0, maxProbe);

  const slackNodes = [];
  if (!o.skipFrameSlack) {
    for (const item of rankedIndices) {
      slackNodes.push(probeActionFrameSlack(playbook, item.idx, item.baseFrame, simFn, DEFAULT_OFFSETS));
    }
  }
  const deadWindow1f = slackNodes.filter((n) => n.isDeadWindow1f);
  const tightNodes = slackNodes.filter((n) => n.isTight && !n.isDeadWindow1f);
  const densePauseClusters = detectDensePauseClusters(baseRes.compiledTimeline, actions);
  const minSlackFrames = slackNodes.length
    ? slackNodes.reduce((m, n) => Math.min(m, n.slackFrames), Infinity)
    : 30;
  const avgSlackFrames = slackNodes.length
    ? Math.round((slackNodes.reduce((s, n) => s + n.slackFrames, 0) / slackNodes.length) * 10) / 10
    : 30;

  // Frame slack sub-score (0..35)
  let slackScore = 35;
  slackScore -= deadWindow1f.length * 10;
  slackScore -= tightNodes.length * 4;
  slackScore -= densePauseClusters.length * 3;
  if (minSlackFrames >= 15 && !densePauseClusters.length) slackScore = Math.min(35, slackScore + 2);
  slackScore = Math.max(0, Math.min(35, slackScore));

  // 2. RNG Penalty sub-score (0..25)
  const rng = collectRngRisks(playbook, o);
  const rngScore = Math.max(0, Math.round((25 - rng.totalPenalty * 0.75) * 10) / 10);

  // 3. Economy & SP margin sub-score (0..15)
  const metrics = baseRes.metrics || {};
  const minDpMargin = Number(metrics.minDpMargin != null ? metrics.minDpMargin : 0);
  const vanguardDpSurplus = Number(metrics.vanguardDpSurplus != null ? metrics.vanguardDpSurplus : 0);
  let econScore = 6;
  econScore += Math.min(5, minDpMargin * 0.8);
  econScore += Math.min(4, Math.max(0, vanguardDpSurplus) * 0.15);
  econScore = Math.max(0, Math.min(15, Math.round(econScore * 10) / 10));

  // 4. Guild Squad Coverage sub-score (0..25, optional when accountPool supplied)
  let squadCoverage = null;
  let coverageScore = null;
  const accounts = (o.accountPool && Array.isArray(o.accountPool.accounts)) ? o.accountPool.accounts : [];
  if (accounts.length > 0 && o.rosterModule) {
    try {
      const probe = o.probeReport || o.rosterModule.probeDowngrades(playbook, { simulatePlaybook: simFn });
      const matchRes = o.rosterModule.matchGuildRoster(playbook, accounts, { simulatePlaybook: simFn, probe });
      const tc = (matchRes && matchRes.stats && matchRes.stats.tierCounts) || {};
      const directReady = Number(tc.DIRECT_READY || 0);
      const needsVerify = Number(tc.NEEDS_VERIFY_MASTERY_MOD || 0);
      const trainable = Number(tc.TRAINABLE || 0);
      const hardBlocked = Number(tc.HARD_POT_BLOCKED || 0);
      const coverageRatio = Math.round((directReady / accounts.length) * 1000) / 1000;
      const usableRatio = Math.round(((directReady + needsVerify) / accounts.length) * 1000) / 1000;
      squadCoverage = {
        totalAccounts: accounts.length,
        directReady,
        needsVerify,
        trainable,
        hardBlocked,
        coverageRatio,
        usableRatio,
        hardLockedPotentials: (probe && probe.layer1 && probe.layer1.hardLockedPotentials) || [],
      };
      coverageScore = Math.max(0, Math.min(25, Math.round((coverageRatio * 20 + usableRatio * 5) * 10) / 10));
    } catch (_) {
      squadCoverage = null;
    }
  }

  let firstClearScore;
  if (coverageScore != null) {
    firstClearScore = Math.round((slackScore + rngScore + econScore + coverageScore) * 10) / 10;
  } else {
    // Re-normalize 75-point sum to 100 when guild pool isn't attached
    firstClearScore = Math.round(((slackScore + rngScore + econScore) / 75) * 1000) / 10;
  }
  firstClearScore = Math.max(0, Math.min(100, firstClearScore));

  const grade = firstClearScore >= 88 ? 'S'
    : (firstClearScore >= 75 ? 'A' : (firstClearScore >= 60 ? 'B' : (firstClearScore >= 45 ? 'C' : 'D')));

  const notes = [];
  if (deadWindow1f.length) notes.push(`存在 ${deadWindow1f.length} 个 1 帧死窗节点（${deadWindow1f.map((n) => n.actionId).join(', ')}）`);
  else if (tightNodes.length) notes.push(`存在 ${tightNodes.length} 个 <5帧紧窗节点`);
  else notes.push(`帧容错充裕（最小安全窗 ${minSlackFrames} 帧）`);
  if (densePauseClusters.length) notes.push(`${densePauseClusters.length} 处 <5帧过密操作`);
  if (rng.risks.length) notes.push(`${rng.risks.length} 项随机风险`);
  else notes.push('零随机确定性解');
  if (squadCoverage) notes.push(`公会并发可打 ${squadCoverage.directReady}/${squadCoverage.totalAccounts} 号`);

  return {
    passed: true,
    firstClearScore,
    grade,
    summaryZh: notes.join(' · '),
    breakdown: {
      frameSlack: slackScore,
      determinism: rngScore,
      economy: econScore,
      squadCoverage: coverageScore,
    },
    frameSlack: {
      probedCount: slackNodes.length,
      minSlackFrames,
      avgSlackFrames,
      deadWindow1f,
      tightNodes,
      densePauseClusters,
      nodes: slackNodes,
    },
    rng,
    economy: {
      minDpMargin,
      vanguardDpSurplus,
      totalFrames: baseRes.totalFrames,
    },
    squadCoverage,
  };
}

/**
 * Rank multiple candidate verified playbooks by highest first-clear score and
 * concurrent guild coverage.
 *
 * candidates: [{ id?, label?, playbook, rationale? }]
 */
function rankCandidateProposals(candidates, opts) {
  const list = Array.isArray(candidates) ? candidates : [];
  const scored = list.map((cand, i) => {
    const id = cand.id || cand.proposalId || `cand_${i + 1}`;
    const label = cand.label || (cand.playbook && cand.playbook.name) || id;
    const evaluation = evaluatePlaybookStability(cand.playbook, opts);
    return {
      id,
      label,
      rationale: cand.rationale || '',
      passed: evaluation.passed,
      firstClearScore: evaluation.firstClearScore,
      grade: evaluation.grade,
      summaryZh: evaluation.summaryZh,
      directReadyAccounts: evaluation.squadCoverage ? evaluation.squadCoverage.directReady : null,
      deadWindow1fCount: evaluation.frameSlack ? evaluation.frameSlack.deadWindow1f.length : null,
      rngRiskCount: evaluation.rng ? evaluation.rng.risks.length : 0,
      evaluation,
    };
  });

  scored.sort((a, b) => {
    if (a.passed !== b.passed) return a.passed ? -1 : 1;
    if (b.firstClearScore !== a.firstClearScore) return b.firstClearScore - a.firstClearScore;
    return (b.directReadyAccounts || 0) - (a.directReadyAccounts || 0);
  });

  return {
    count: scored.length,
    recommendedId: scored.length && scored[0].passed ? scored[0].id : null,
    ranked: scored.map((item, rankIdx) => Object.assign({ rank: rankIdx + 1 }, item)),
  };
}

module.exports = {
  evaluatePlaybookStability,
  rankCandidateProposals,
  probeActionFrameSlack,
  detectDensePauseClusters,
  collectRngRisks,
};
