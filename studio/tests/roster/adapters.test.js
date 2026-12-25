'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const A = require(path.join(__dirname, '../../src/roster/account_adapters'));
const { sklandChar, sklandAccount, maaOper } = require('./fixtures');

test('Skland potentialRank 0..5 normalizes to internal potential 1..6 exactly', () => {
  const chars = [0, 1, 2, 3, 4, 5].map((pr) => {
    const c = sklandChar(`char_10${pr}_op`, {});
    c.potentialRank = pr;
    return c;
  });
  const { account, errors } = A.normalizeAccount(sklandAccount('博士A', chars));
  assert.equal(errors.length, 0);
  assert.equal(account.sourceFormat, 'skland');
  for (let pr = 0; pr <= 5; pr++) assert.equal(account.operators[`char_10${pr}_op`].potential, pr + 1);
});

test('MAA potential 1..6 stays 1..6 (never double-shifted)', () => {
  const opers = [1, 2, 3, 4, 5, 6].map((p) => maaOper(`char_20${p}_op`, { pot: p }));
  const { account, errors } = A.normalizeAccount(opers);
  assert.equal(errors.length, 0);
  assert.equal(account.sourceFormat, 'maa');
  for (let p = 1; p <= 6; p++) assert.equal(account.operators[`char_20${p}_op`].potential, p);
});

test('out-of-range potentials are rejected per format without crashing', () => {
  const bad = sklandChar('char_301_bad', {}); bad.potentialRank = 6; // would be 7 潜
  const ok = sklandChar('char_302_ok', {});
  const r1 = A.normalizeAccount(sklandAccount('x', [bad, ok]));
  assert.equal(r1.errors.length, 1);
  assert.equal(r1.errors[0].code, 'POTENTIAL_OUT_OF_RANGE');
  assert.ok(r1.account.operators.char_302_ok);
  assert.ok(!r1.account.operators.char_301_bad);
  const r2 = A.normalizeAccount([maaOper('char_401_a', { pot: 0 }), maaOper('char_402_b', { pot: 7 }), maaOper('char_403_c', { pot: 6 })]);
  assert.deepEqual(r2.errors.map((e) => e.code), ['POTENTIAL_OUT_OF_RANGE', 'POTENTIAL_OUT_OF_RANGE']);
  assert.equal(r2.account.operators.char_403_c.potential, 6);
});

test('Skland extracts FULL unlocked module dictionary + mastery map (array and map forms)', () => {
  const c = sklandChar('char_1035_wisdel', {
    skills: [10, 8, 7],
    modules: { uniequip_001_wisdel: 1, uniequip_002_wisdel: 3, uniequip_003_wisdel: 2 }
  });
  c.defaultEquipId = 'uniequip_003_wisdel'; // currently worn != max
  const { account } = A.normalizeAccount({ data: { chars: [c] } });
  const op = account.operators.char_1035_wisdel;
  assert.deepEqual(op.unlockedModules, { uniequip_001_wisdel: 1, uniequip_002_wisdel: 3, uniequip_003_wisdel: 2 });
  assert.equal(op.defaultEquipId, 'uniequip_003_wisdel');
  assert.deepEqual(op.skills, { 1: 10, 2: 8, 3: 7 });
  assert.equal(op.skillsById.skchr_1035_wisdel_1, 10);
  assert.equal(op.hasMasteryInfo, true);
  assert.equal(op.hasModuleInfo, true);

  const mapForm = sklandChar('char_4064_mlynar', {});
  delete mapForm.equip;
  mapForm.equips = { uniequip_002_mlynar: { level: 2 }, uniequip_003_mlynar: 3 };
  mapForm.mainSkillLvl = 5;
  mapForm.evolvePhase = 1;
  const r = A.normalizeAccount({ chars: [mapForm] });
  const m = r.account.operators.char_4064_mlynar;
  assert.deepEqual(m.unlockedModules, { uniequip_002_mlynar: 2, uniequip_003_mlynar: 3 });
  assert.deepEqual(m.skills, { 1: 5, 2: 5, 3: 5 }, 'mainSkillLvl < 7 ignores specializeLevel');
});

test('MAA marks partial fields and toOperatorBuild assumes M3/Mod3 with needsVerify', () => {
  const { account } = A.normalizeAccount({ operators: [maaOper('char_2025_shu', { pot: 3 })] });
  const op = account.operators.char_2025_shu;
  assert.equal(op.hasMasteryInfo, false);
  assert.equal(op.hasModuleInfo, false);
  assert.equal(op.sourceFormat, 'maa');
  const { build, needsVerify } = A.toOperatorBuild(op, { skillIndex: 3, moduleId: 'uniequip_002_shu' });
  assert.equal(build.potential, 3);
  assert.equal(build.skillLevel, 10);
  assert.equal(build.moduleLevel, 3);
  assert.deepEqual(needsVerify.map((v) => v.field).sort(), ['moduleLevel', 'skillLevel']);
});

test('wrappers, account arrays, aliasResolver and privacy-safe account ids', () => {
  const skl = sklandAccount('群友甲', [sklandChar('char_222_bpipe', { pot: 4 })], '123456789');
  const maa = [{ name: '风笛', own: true, elite: 2, level: 80, potential: 2, rarity: 6 }];
  const aliasResolver = (n) => ({ 风笛: 'char_222_bpipe' }[n] || null);
  const { accounts, errors, stats } = A.importAccounts([skl, { name: 'maa号', operators: maa }, 42, { foo: 1 }], { aliasResolver });
  assert.equal(accounts.length, 2);
  assert.equal(errors.length, 2, 'malformed entries reported, not thrown');
  assert.equal(stats.byFormat.skland, 1);
  assert.equal(stats.byFormat.maa, 1);
  assert.equal(accounts[0].operators.char_222_bpipe.potential, 4);
  assert.equal(accounts[1].operators.char_222_bpipe.potential, 2);
  assert.ok(!JSON.stringify(accounts).includes('123456789'), 'raw uid never stored');
  assert.match(accounts[0].accountId, /^skl_[0-9a-f]{12}$/);
  // single MAA array (not mistaken for an account collection)
  const single = A.importAccounts([maaOper('char_151_myrtle', { pot: 6 })]);
  assert.equal(single.accounts.length, 1);
  assert.equal(single.accounts[0].operators.char_151_myrtle.potential, 6);
  assert.equal(A.detectFormat({ data: { chars: [sklandChar('char_1_x')] } }), 'skland');
  assert.equal(A.detectFormat([maaOper('char_1_x')]), 'maa');
});

test('MAA unowned operators are skipped; unresolved names reported', () => {
  const { account, errors } = A.normalizeAccount([maaOper('char_1_a', { own: false }), { name: '不存在', own: true, elite: 2, level: 1, potential: 1 }]);
  assert.equal(Object.keys(account.operators).length, 0);
  assert.equal(errors[0].code, 'UNRESOLVED_CHAR');
});
