'use strict';
/**
 * Guild roster matcher (50 号真实全队仿真筛号).
 *
 * Step 1: prune accounts missing >= 2 hard-locked operators (Layer-1 OAT hard
 *         potential floor; a missing operator also counts) in < 1ms.
 * Step 2: per surviving account, enumerate `+1 max-spec friend support`
 *         candidates (missing operators first, then operators below the hard
 *         pot/spec floor), build the account's REAL squad stats (MAA accounts
 *         are simulated at assumed M3/Mod3 while keeping `needsVerifyFields`)
 *         and run `simulatePlaybook` on the FULL squad.
 * Step 3: classify into DIRECT_READY / NEEDS_VERIFY_MASTERY_MOD / TRAINABLE /
 *         HARD_POT_BLOCKED.
 */

const adapters = require('./account_adapters');
const prober = require('./downgrade_prober');

const TIERS = Object.freeze({
  DIRECT_READY: 'DIRECT_READY',
  NEEDS_VERIFY_MASTERY_MOD: 'NEEDS_VERIFY_MASTERY_MOD',
  TRAINABLE: 'TRAINABLE',
  HARD_POT_BLOCKED: 'HARD_POT_BLOCKED'
});
const TIER_LABELS = Object.freeze({
  DIRECT_READY: '✅ 直接可打',
  NEEDS_VERIFY_MASTERY_MOD: '❔ 潜能达标·待核实专精/模组',
  TRAINABLE: '🔧 补练可打',
  HARD_POT_BLOCKED: '❌ 硬潜能缺失'
});
const TRAINABLE_FIELDS = Object.freeze(['elite', 'level', 'skillLevel', 'moduleLevel']);

function nowMs() { return Number(process.hrtime.bigint()) / 1e6; }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function requiredEliteFor(slot, floors) {
  let e = 0;
  if (slot.skillIndex === 2) e = 1;
  if (slot.skillIndex >= 3) e = 2;
  if (floors) {
    if ((floors.skillLevel || 0) > 7) e = 2;
    if (slot.moduleId && (floors.moduleLevel || 0) > 0) e = 2;
    if ((floors.level || 1) > 1) e = 2; // level ladder is probed at E2
  }
  return e;
}

function ensureAccounts(accounts, options) {
  const out = []; const errors = [];
  (accounts || []).forEach((a, i) => {
    if (a && isObj(a.operators) && typeof a.sourceFormat === 'string') { out.push(a); return; }
    try {
      const { account, errors: errs } = adapters.normalizeAccount(a, { index: i, aliasResolver: options.aliasResolver });
      out.push(account); errors.push(...errs);
    } catch (err) {
      errors.push({ source: i, code: err.code || 'IMPORT_FAILED', message: err.message });
    }
  });
  return { accounts: out, errors };
}

/**
 * Match a guild roster against a playbook.
 * @param {object} playbook
 * @param {Array} accounts normalized accounts (or raw Skland/MAA payloads)
 * @param {object} [options] { simulatePlaybook, simOptions, probe, friendSupport=true, maxFriendCandidates=3, roleOverrides }
 */
function matchGuildRoster(playbook, accounts, options = {}) {
  const t0 = nowMs();
  const simulate = prober.resolveSimulate(options);
  const runner = options.runner || prober.createSimRunner(playbook, simulate, options.simOptions);
  const squad = prober.getSquad(playbook, options);
  const maxBuild = {};
  for (const s of squad) maxBuild[s.charId] = Object.assign({}, s.baseline);

  // Layer-1 hard floors (reuse a cached probe when provided).
  let probe = options.probe || null;
  let probeMs = 0;
  if (!probe) {
    const tp = nowMs();
    probe = prober.probeDowngrades(playbook, Object.assign({}, options, { layers: [1], runner }));
    probeMs = nowMs() - tp;
  }
  const baselinePassed = probe.baseline ? probe.baseline.passed : true;
  const hardFloors = (probe.layer1 && probe.layer1.hardFloors) || {};
  const jointSafe = (probe.layer2 && probe.layer2.jointSafeBuilds) || null;
  const baseDeployOrder = (probe.baseline && probe.baseline.deployOrder) || [];
  const friendEnabled = options.friendSupport !== false;
  const maxFriendCandidates = options.maxFriendCandidates || 3;

  const { accounts: normalized, errors } = ensureAccounts(accounts, options);
  const results = [];
  const tiers = { DIRECT_READY: [], NEEDS_VERIFY_MASTERY_MOD: [], TRAINABLE: [], HARD_POT_BLOCKED: [] };
  let pruned = 0;
  const tm = nowMs();

  const simViable = (builds) => {
    const res = runner.run(builds);
    const inv = prober.detectDeployOrderInversion(baseDeployOrder, res.deployOrder);
    return { res, inv, ok: !!res.passed && !inv.inverted };
  };

  for (const account of normalized) {
    const ops = account.operators || {};
    const simsBefore = runner.stats.sims + runner.stats.cacheHits;
    const entry = {
      accountId: account.accountId,
      name: account.name,
      sourceFormat: account.sourceFormat,
      tier: null,
      label: null,
      friendSupport: null,
      needsVerifyFields: [],
      upgrades: [],
      blockers: [],
      reason: null,
      attempts: [],
      simsRun: 0,
      sim: null
    };

    // ---------- Step 1: hard potential floor prune ----------
    const missing = []; const belowPot = []; const belowSpec = [];
    for (const s of squad) {
      const op = ops[s.charId];
      const floors = hardFloors[s.charId] || {};
      if (!op || op.owned === false) { missing.push(s.charId); continue; }
      if (op.potential < (floors.potential || 1)) { belowPot.push(s.charId); continue; }
      const { build } = adapters.toOperatorBuild(op, s.slot);
      if (op.elite < requiredEliteFor(s.slot, floors)
        || build.skillLevel < (floors.skillLevel || 1)
        || (s.slot.moduleId && build.moduleLevel < (floors.moduleLevel || 0))
        || (op.elite >= 2 && build.level < (floors.level || 1))) belowSpec.push(s.charId);
    }
    const hardMisses = missing.concat(belowPot);
    if (!baselinePassed) {
      entry.tier = TIERS.HARD_POT_BLOCKED; entry.reason = 'BASELINE_FAILED';
    } else if (hardMisses.length >= 2 || (!friendEnabled && hardMisses.length >= 1)) {
      pruned++;
      entry.tier = TIERS.HARD_POT_BLOCKED;
      entry.reason = hardMisses.length >= 2 ? 'MISSING_GE_2_HARD_POT' : 'HARD_POT_MISSING_NO_SUPPORT';
      entry.blockers = hardMisses.map((charId) => ({
        charId,
        reason: missing.includes(charId) ? 'MISSING' : 'POTENTIAL_BELOW_FLOOR',
        have: missing.includes(charId) ? null : ops[charId].potential,
        need: (hardFloors[charId] || {}).potential || 1
      }));
    } else {
      // ---------- Step 2: real full-squad sim with +1 friend support ----------
      let candidates;
      if (!friendEnabled) candidates = [null];
      else if (hardMisses.length === 1) candidates = [hardMisses[0]];
      else {
        const rest = squad.filter((s) => !belowSpec.includes(s.charId) && ops[s.charId] && ops[s.charId].potential < maxBuild[s.charId].potential)
          .sort((a, b) => (a.priority - b.priority) || (a.index - b.index)).map((s) => s.charId);
        candidates = [null].concat(belowSpec, rest).slice(0, 1 + maxFriendCandidates);
      }

      const realBuilds = (friend, upgradeTargets) => {
        const builds = {}; const verify = []; const upgrades = []; let structural = false;
        for (const s of squad) {
          if (s.charId === friend) { builds[s.charId] = Object.assign({}, maxBuild[s.charId]); continue; }
          const op = ops[s.charId];
          if (!op) { structural = true; builds[s.charId] = Object.assign({}, maxBuild[s.charId]); continue; }
          const { build, needsVerify } = adapters.toOperatorBuild(op, s.slot);
          const reqElite = requiredEliteFor(s.slot, null);
          if (upgradeTargets) {
            const tgt = upgradeTargets[s.charId];
            const needE = Math.max(reqElite, requiredEliteFor(s.slot, tgt));
            if (build.elite < needE) {
              upgrades.push({ charId: s.charId, field: 'elite', from: build.elite, to: needE });
              if (needE >= 2) upgrades.push({ charId: s.charId, field: 'level', from: build.level, to: Math.max(1, tgt.level || 1) });
              build.elite = needE;
              build.level = needE >= 2 ? Math.max(1, tgt.level || 1) : build.level;
              if (needE >= 2 && !op.hasMasteryInfo) { build.skillLevel = 10; needsVerify.push({ charId: s.charId, field: 'skillLevel', assumed: 10 }); }
              if (needE >= 2 && s.slot.moduleId && !op.hasModuleInfo) { build.moduleLevel = 3; needsVerify.push({ charId: s.charId, field: 'moduleLevel', assumed: 3 }); }
            }
            for (const f of ['level', 'skillLevel', 'moduleLevel']) {
              if (f === 'moduleLevel' && !s.slot.moduleId) continue;
              const want = tgt[f];
              if (want != null && build[f] < want && build.elite >= 2) {
                if (!upgrades.some((u) => u.charId === s.charId && u.field === f)) upgrades.push({ charId: s.charId, field: f, from: build[f], to: want });
                else upgrades.find((u) => u.charId === s.charId && u.field === f).to = want;
                build[f] = want;
              }
            }
          } else if (build.elite < reqElite) structural = true; // selected skill not unlocked yet
          builds[s.charId] = build;
          verify.push(...needsVerify);
        }
        return { builds, verify, upgrades, structural };
      };

      // 2a: as-is (+ friend)
      let found = null;
      for (const friend of candidates) {
        const rb = realBuilds(friend, null);
        if (rb.structural) { entry.attempts.push({ friend, mode: 'as-is', skipped: 'STRUCTURAL_GAP' }); continue; }
        const r = simViable(rb.builds);
        entry.attempts.push({ friend, mode: 'as-is', passed: !!r.res.passed, aggroFlipped: r.inv.inverted });
        if (r.ok) { found = { friend, rb, r }; break; }
      }
      if (found) {
        entry.friendSupport = found.friend;
        entry.needsVerifyFields = found.rb.verify;
        entry.tier = found.rb.verify.length ? TIERS.NEEDS_VERIFY_MASTERY_MOD : TIERS.DIRECT_READY;
        entry.sim = summarizeSim(found.r.res);
      } else {
        // 2b: trainable — raise non-potential fields to floors, then to max.
        const targetsList = [];
        const floorTargets = {};
        for (const s of squad) {
          const f = (jointSafe && jointSafe[s.charId]) || hardFloors[s.charId] || {};
          const h = hardFloors[s.charId] || {};
          floorTargets[s.charId] = {
            level: Math.max(f.level || 1, h.level || 1),
            skillLevel: Math.max(f.skillLevel || 1, h.skillLevel || 1),
            moduleLevel: Math.max(f.moduleLevel || 0, h.moduleLevel || 0)
          };
        }
        targetsList.push(floorTargets);
        const maxTargets = {};
        for (const s of squad) maxTargets[s.charId] = { level: maxBuild[s.charId].level, skillLevel: maxBuild[s.charId].skillLevel, moduleLevel: maxBuild[s.charId].moduleLevel };
        targetsList.push(maxTargets);
        const trainCandidates = hardMisses.length === 1 ? [hardMisses[0]] : (friendEnabled ? candidates.filter((c) => c !== null).concat([null]) : [null]);
        let best = null;
        for (const targets of targetsList) {
          for (const friend of trainCandidates) {
            const rb = realBuilds(friend, targets);
            if (rb.structural) continue;
            if (best && rb.upgrades.length >= best.rb.upgrades.length) continue;
            const r = simViable(rb.builds);
            entry.attempts.push({ friend, mode: targets === maxTargets ? 'train-max' : 'train-floor', upgrades: rb.upgrades.length, passed: !!r.res.passed, aggroFlipped: r.inv.inverted });
            if (r.ok && rb.upgrades.length) { best = { friend, rb, r }; }
            else if (r.ok && !rb.upgrades.length) { best = { friend, rb, r, noUpgrade: true }; }
          }
          if (best) break;
        }
        if (best && !best.noUpgrade) {
          entry.tier = TIERS.TRAINABLE;
          entry.friendSupport = best.friend;
          entry.upgrades = best.rb.upgrades;
          entry.needsVerifyFields = best.rb.verify;
          entry.sim = summarizeSim(best.r.res);
        } else if (best && best.noUpgrade) {
          entry.friendSupport = best.friend;
          entry.needsVerifyFields = best.rb.verify;
          entry.tier = best.rb.verify.length ? TIERS.NEEDS_VERIFY_MASTERY_MOD : TIERS.DIRECT_READY;
          entry.sim = summarizeSim(best.r.res);
        } else {
          // ---------- HARD_POT_BLOCKED: attribute blocking potentials ----------
          entry.tier = TIERS.HARD_POT_BLOCKED;
          entry.reason = 'SIM_FAILED_WITH_SUPPORT';
          const friend = hardMisses.length === 1 ? hardMisses[0] : null;
          const base = realBuilds(friend, maxTargets);
          const lowPot = squad.filter((s) => s.charId !== friend && ops[s.charId] && ops[s.charId].potential < maxBuild[s.charId].potential)
            .sort((a, b) => (a.priority - b.priority) || (a.index - b.index)).slice(0, options.maxBlockerProbes || 4);
          for (const s of lowPot) {
            const b = prober.cloneBuilds(base.builds);
            b[s.charId].potential = maxBuild[s.charId].potential;
            const r = simViable(b);
            if (r.ok) entry.blockers.push({ charId: s.charId, reason: 'POTENTIAL_INSUFFICIENT_IN_SQUAD', have: ops[s.charId].potential, need: maxBuild[s.charId].potential });
          }
          if (friend) entry.blockers.unshift({ charId: friend, reason: missing.includes(friend) ? 'MISSING' : 'POTENTIAL_BELOW_FLOOR', coveredByFriend: true });
          const last = simViable(base.builds);
          entry.sim = summarizeSim(last.res);
        }
      }
    }
    entry.label = TIER_LABELS[entry.tier];
    entry.simsRun = runner.stats.sims + runner.stats.cacheHits - simsBefore;
    results.push(entry);
    tiers[entry.tier].push(entry.accountId);
  }

  const matchMs = nowMs() - tm;
  return {
    tiers,
    results,
    errors,
    probe,
    stats: {
      accounts: normalized.length,
      pruned,
      simsRun: runner.stats.sims,
      cacheHits: runner.stats.cacheHits,
      probeMs,
      matchMs,
      elapsedMs: nowMs() - t0,
      tierCounts: Object.fromEntries(Object.entries(tiers).map(([k, v]) => [k, v.length]))
    }
  };
}

function summarizeSim(res) {
  if (!res) return null;
  const m = res.metrics || {};
  return {
    passed: !!res.passed,
    minDpMargin: m.minDpMargin != null ? m.minDpMargin : null,
    vanguardDpSurplus: m.vanguardDpSurplus != null ? m.vanguardDpSurplus : null,
    violations: (res.violations || []).slice(0, 5)
  };
}

module.exports = { TIERS, TIER_LABELS, TRAINABLE_FIELDS, matchGuildRoster };
