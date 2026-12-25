'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  toNativeFsPath, assertNativePath, safeFileUrl, sanitizeFileName, exportTimelineToolJson, buildDualTrackDocument,
  resolveTimelineTool, launchTimelineTool, launchConverter, buildRunAsCommand, assertAsInvoker, MAIN_APP_EXECUTION_LEVEL,
} = require('../../src/runtime/timeline_tool_launcher');

const NODES = [
  { frame: 120, label: '风笛 部署', charId: 'char_222_bpipe', action: 'deploy' },
  { frame: 300, label: '暂停：缇缇 S2', autoPause: true },
  { frame: 303, label: '暂停：黍 S3', autoPause: true },
  { frame: 450, label: '酒神 S1', charId: 'char_1042_phatm2', action: 'skill' },
];

function fakeSpawn() {
  const calls = [];
  const fn = (cmd, args, opts) => { const c = new EventEmitter(); c.pid = 77; c.unref = () => { c.unrefd = true; }; calls.push({ cmd, args, opts, c }); return c; };
  return { fn, calls };
}

test('#5-799-C native paths survive export without URI truncation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-tl-'));
  try {
    const dir = path.join(root, '#5-799-C 合约');
    const r = exportTimelineToolJson(NODES, { dir, fileName: '#5-799-C-2轨', useInterop: false });
    assert.equal(r.path, path.join(dir, '#5-799-C-2轨.json'));
    assert.ok(!/^file:/i.test(r.path));
    assert.ok(fs.existsSync(r.path));
    assert.ok(r.path.includes('#5-799-C'));
    const doc = JSON.parse(fs.readFileSync(r.path, 'utf8'));
    assert.equal(doc.tracks.length, 2);
    assert.equal(doc.tracks[0].nodes.length, 4);
    assert.equal(doc.tracks[1].nodes.length, 2);
    assert.ok(doc.tracks[1].nodes.every((n) => n.auto_pause === true));
    assert.equal(r.warnings[0].code, 'ADJACENT_PAUSE_LT_5F');
    // dir given as an (encoded) URL is converted back to the native path, '#' intact
    const r2 = exportTimelineToolJson(NODES, { dir: safeFileUrl(dir), fileName: 'b', useInterop: false });
    assert.equal(path.dirname(r2.path), dir);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('toNativeFsPath handles encoded and dangerous unencoded file:// URIs', () => {
  if (process.platform === 'win32') {
    assert.equal(toNativeFsPath('file:///C:/Users/a/%235-799-C/x.json'), 'C:\\Users\\a\\#5-799-C\\x.json');
    assert.equal(toNativeFsPath('file:///C:/Users/a/#5-799-C/x.json'), 'C:\\Users\\a\\#5-799-C\\x.json');
    assert.equal(toNativeFsPath('file:///D:/攻略/%E5%90%88%E7%BA%A6%20#5-799-C.json'), 'D:\\攻略\\合约 #5-799-C.json');
  } else {
    assert.equal(toNativeFsPath('file:///tmp/%235-799-C/x.json'), '/tmp/#5-799-C/x.json');
    assert.equal(toNativeFsPath('file:///tmp/#5-799-C/x.json'), '/tmp/#5-799-C/x.json');
  }
  assert.ok(safeFileUrl(path.resolve('#5-799-C.json')).includes('%235-799-C'));
  assert.throws(() => assertNativePath('file:///C:/a/#5.json'), /URI/);
  assert.equal(sanitizeFileName('#5-799-C: K/强杀?'), '#5-799-C_ K_强杀_');
  assert.equal(sanitizeFileName('CON'), '_CON');
});

test('export accepts an injected canonical serializer and prebuilt docs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-tl2-'));
  try {
    const r = exportTimelineToolJson(NODES, { dir: root, name: '#5-799-C', toTimelineToolJson: (nodes, o) => ({ name: o.name, custom: nodes.length }) });
    assert.equal(path.basename(r.path), '#5-799-C.json');
    assert.equal(JSON.parse(fs.readFileSync(r.path, 'utf8')).custom, 4);
    const doc = buildDualTrackDocument(NODES, { name: 'x' });
    const r2 = exportTimelineToolJson(doc, { dir: root });
    assert.equal(path.basename(r2.path), 'x.json');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('launchTimelineTool: normal launch stays non-elevated; runas only when requested', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-tl3-'));
  try {
    const sideDir = path.join(root, 'res', 'sidecars', 'timeline_tool');
    fs.mkdirSync(path.join(sideDir, '小工具'), { recursive: true });
    fs.writeFileSync(path.join(sideDir, 'TimelineTool_20260713.exe'), '');
    fs.writeFileSync(path.join(sideDir, '小工具', 'json_to_excel.exe'), '');
    const resolved = resolveTimelineTool({ resourcesPath: path.join(root, 'res'), devRoot: path.join(root, 'none') });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.converters.jsonToExcel, path.join(sideDir, '小工具', 'json_to_excel.exe'));
    assert.equal(resolved.converters.excelToJson, null);
    const jsonPath = path.join(root, '#5-799-C', 'tl.json');
    const sp = fakeSpawn();
    const normal = launchTimelineTool({ exePath: resolved.exePath, jsonPath, passFileArg: true, spawnFn: sp.fn });
    assert.equal(normal.elevated, false);
    assert.equal(sp.calls[0].cmd, resolved.exePath);
    assert.deepEqual(sp.calls[0].args, [jsonPath]);
    assert.equal(sp.calls[0].opts.cwd, sideDir);
    assert.equal(sp.calls[0].c.unrefd, true);
    const elev = launchTimelineTool({ exePath: resolved.exePath, jsonPath, passFileArg: true, elevate: true, spawnFn: sp.fn });
    assert.equal(elev.elevated, true);
    assert.equal(sp.calls[1].cmd, 'powershell.exe');
    assert.match(elev.psCommand, /-Verb RunAs/);
    assert.ok(elev.psCommand.includes('#5-799-C'));
    assert.equal(buildRunAsCommand("C:\\it's\\a.exe"), "Start-Process -FilePath 'C:\\it''s\\a.exe' -WorkingDirectory 'C:\\it''s' -Verb RunAs");
    const conv = launchConverter('jsonToExcel', jsonPath, { resolved, spawnFn: sp.fn });
    assert.deepEqual(conv.args, [jsonPath]);
    assert.equal(launchConverter('excelToJson', jsonPath, { resolved, spawnFn: sp.fn }).ok, false);
    assert.equal(launchTimelineTool({ resourcesPath: path.join(root, 'nope'), devRoot: path.join(root, 'none'), spawnFn: sp.fn }).ok, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('main app execution level guard stays asInvoker', () => {
  assert.equal(MAIN_APP_EXECUTION_LEVEL, 'asInvoker');
  assert.equal(assertAsInvoker({ win: { requestedExecutionLevel: 'asInvoker' } }), true);
  assert.equal(assertAsInvoker({}), true);
  assert.throws(() => assertAsInvoker({ win: { requestedExecutionLevel: 'requireAdministrator' } }), /asInvoker/);
});
