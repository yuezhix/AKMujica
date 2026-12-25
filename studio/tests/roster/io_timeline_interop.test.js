'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const io = require(path.join(__dirname, '..', '..', 'src', 'io'));
const {
  toTimelineToolJson, fromTimelineToolJson, checkAdjacentPauses, buildPresetName, loadNamingConfig,
  toArkpart, fromArkpart, toCsv, fromCsv, FULL_TRACK_NAME, PAUSE_TRACK_NAME,
} = io;

const NODES = [
  { frame: 0, label: '开局部署', charId: 'char_002_amiya', action: 'deploy' },
  { frame: 90, label: '开技能, "大招"', charId: 'char_002_amiya', action: 'skill_start', autoPause: true, note: '多行\n备注' },
  { frame: 93, label: '紧跟暂停', autoPause: true },
  { frame: 300, label: '撤退\t换人', charId: 'char_017_huang', action: 'retreat', autoPause: true, note: ' 前后空格 ' },
];

test('TimelineTool dual-track JSON: full track + auto-pause track, round-trip', () => {
  const json = toTimelineToolJson(NODES, { name: '测试轴' });
  assert.strictEqual(json.tracks.length, 2);
  assert.strictEqual(json.tracks[0].name, FULL_TRACK_NAME);
  assert.strictEqual(json.tracks[1].name, PAUSE_TRACK_NAME);
  assert.strictEqual(json.tracks[0].nodes.length, 4);
  assert.ok(json.tracks[0].nodes.every((n) => n.auto_pause === false));
  assert.deepStrictEqual(json.tracks[1].nodes.map((n) => n.frame), [90, 93, 300]);
  assert.ok(json.tracks[1].nodes.every((n) => n.auto_pause === true));
  assert.strictEqual(json.tracks[1].track_pause, true);
  assert.strictEqual(json.fps, 30);
  // warnings are attached but never serialized into the file
  assert.ok(!('warnings' in JSON.parse(JSON.stringify(json))));
  const back = fromTimelineToolJson(JSON.stringify(json));
  assert.deepStrictEqual(back, NODES);
});

test('adjacent auto-pause < 5 frames produces ADJACENT_PAUSE_LT_5F with 划火柴/AFA advice', () => {
  const json = toTimelineToolJson(NODES, { name: 'x' });
  assert.strictEqual(json.warnings.length, 1);
  const w = json.warnings[0];
  assert.strictEqual(w.code, 'ADJACENT_PAUSE_LT_5F');
  assert.strictEqual(w.frameA, 90);
  assert.strictEqual(w.frameB, 93);
  assert.strictEqual(w.gap, 3);
  assert.match(w.advice, /划火柴/);
  assert.match(w.advice, /AFA/);
  assert.deepStrictEqual(checkAdjacentPauses([{ frame: 10, label: 'a', autoPause: true }, { frame: 15, label: 'b', autoPause: true }]), []);
  assert.strictEqual(checkAdjacentPauses([{ frame: 10, label: 'a', autoPause: true }, { frame: 14, label: 'b', autoPause: true }]).length, 1);
  // non-pause nodes in between don't matter
  assert.strictEqual(checkAdjacentPauses([{ frame: 10, label: 'a', autoPause: true }, { frame: 11, label: 'x' }, { frame: 12, label: 'b', autoPause: true }])[0].gap, 2);
  assert.strictEqual(checkAdjacentPauses([{ frame: 10, label: 'a', autoPause: true }, { frame: 18, label: 'b', autoPause: true }], { minGap: 10 }).length, 1);
});

test('naming preset 合约攻略 -> #5-799-C-<编队>-2轨-<timestamp>', () => {
  const now = new Date(2026, 11, 25, 9, 8, 7);
  const name = buildPresetName('合约攻略', { 编队编号: '3' }, undefined, { now });
  assert.strictEqual(name, '#5-799-C-3-2轨-20261225090807');
  assert.match(buildPresetName('合约攻略', { 编队编号: 'A' }), /^#5-799-C-A-2轨-\d{14}$/);
  assert.throws(() => buildPresetName('合约攻略', {}), (e) => e.code === 'NAMING_FIELD_REQUIRED' && e.fields.includes('编队编号'));
  assert.throws(() => buildPresetName('不存在', {}), (e) => e.code === 'NAMING_PRESET_NOT_FOUND');
  // naming_config.json-shaped config (e.g. loaded from the TimelineTool folder)
  const cfg = loadNamingConfig(JSON.stringify({ enabled: true, default_preset: '极简', presets: [{ name: '极简', fields: [
    { label: '名称', default: '', allow_empty: false }, { label: '轨道数', default: 'AUTO_TRACKS', allow_empty: true },
  ] }] }));
  assert.strictEqual(cfg.default_preset, '极简');
  assert.strictEqual(buildPresetName(null, { 名称: '日常/少人' }, cfg, { tracks: 3 }), '日常_少人-3轨');
  // toTimelineToolJson uses naming and AUTO_TRACKS = actual track count
  const json = toTimelineToolJson(NODES, { naming: { preset: '合约攻略', values: { 编队编号: '7', 打法: 'K' } }, now });
  assert.strictEqual(json.name, '#5-799-K-7-2轨-20261225090807');
  assert.strictEqual(loadNamingConfig().presets.length, 3);
});

test('arkpart friendly/enemy/overview export & import round-trip', () => {
  const friendlyNodes = NODES.filter((n) => n.action !== undefined || true).map((n) => ({ ...n }));
  const part = toArkpart(friendlyNodes, 'friendly');
  assert.strictEqual(part.format, 'ark-timeline-section');
  assert.strictEqual(part.formatVersion, 1);
  assert.strictEqual(part.section, 'friendly');
  assert.ok(Array.isArray(part.data.friendlies));
  assert.ok(part.data.events.every((e) => ['deploy', 'retreat', 'skill_start', 'skill_end', 'friendly_attack'].includes(e.type)));
  assert.strictEqual(part.data.events[0].timeFrames, 0);
  const back = fromArkpart(JSON.stringify(part), 'friendly');
  assert.deepStrictEqual(back.nodes, NODES);
  assert.throws(() => fromArkpart(part, 'enemy'), (e) => e.code === 'SECTION_MISMATCH');

  const enemyNodes = [{ frame: 120, label: '敌人出手', charId: 'E1', action: 'enemy_attack' }, { frame: 150, label: '冻结', charId: 'E1', action: 'control_start', autoPause: true }];
  const ep = toArkpart(enemyNodes, 'enemy');
  assert.strictEqual(ep.data.events[0].startFrames, 120);
  assert.deepStrictEqual(fromArkpart(ep).nodes, enemyNodes);

  const all = [...NODES, ...enemyNodes];
  const op = toArkpart(all, 'overview', { name: '综合' });
  assert.strictEqual(op.data.name, '综合');
  assert.deepStrictEqual(fromArkpart(op, 'overview').nodes, [...all].sort((a, b) => a.frame - b.frame));

  // planner-native state (no mujica annotations) is also readable
  const native = { format: 'ark-timeline-section', formatVersion: 1, section: 'friendly', exportedAt: 'x', data: { friendlies: [{ id: 'F1' }], events: [
    { id: 'ev2', type: 'friendly_attack', actorId: 'F1', targetId: 'E1', startFrames: 180, hitFrames: 183 },
    { id: 'ev1', type: 'deploy', actorId: 'F1', timeFrames: 150, note: '初始部署' },
  ] } };
  assert.deepStrictEqual(fromArkpart(native).nodes, [
    { frame: 150, label: '初始部署', charId: 'F1', action: 'deploy' },
    { frame: 180, label: '我方攻击', charId: 'F1', action: 'friendly_attack', note: 'hit@183' },
  ]);
  // planner state in -> section filter like the planner does
  const st = toArkpart({ friendlies: [{ id: 'F1' }], enemies: [{ id: 'E1' }], events: native.data.events.concat([{ id: 'e3', type: 'control_end', actorId: 'E1', timeFrames: 9 }]) }, 'enemy');
  assert.deepStrictEqual(st.data.events.map((e) => e.type), ['control_end']);
});

test('CSV (BOM, comma) and TSV round-trip with quoting', () => {
  const csv = toCsv(NODES, { delimiter: ',', bom: true });
  assert.strictEqual(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.includes('"开技能, ""大招"""'));
  assert.deepStrictEqual(fromCsv(csv), NODES);

  const tsv = toCsv(NODES, { delimiter: '\t', bom: true });
  assert.ok(tsv.split('\r\n')[0].includes('\t'));
  assert.deepStrictEqual(fromCsv(tsv), NODES);

  // LF-only, no BOM, Chinese headers, Buffer input
  const lf = toCsv(NODES, { bom: false }).replace(/\r\n/g, '\n');
  assert.deepStrictEqual(fromCsv(lf), NODES);
  const zh = '\ufeff帧\t名称\t自动暂停\r\n30\t部署\t是\r\n1:05\t技能\t\r\n';
  assert.deepStrictEqual(fromCsv(Buffer.from(zh, 'utf8')), [{ frame: 30, label: '部署', autoPause: true }, { frame: 35, label: '技能' }]);
  assert.throws(() => fromCsv('frame,label\nabc,x\n'), (e) => e.code === 'INVALID_CSV');
});
