'use strict';
/**
 * PC-client fallback: export dual-track TimelineTool JSON to a NATIVE path and launch
 * `TimelineTool_20260713.exe` (optionally elevated via UAC `runas` — only that external
 * process; the Electron app itself always stays `asInvoker` so Windows drag-and-drop keeps working).
 *
 * Path rule: contract names like `#5-799-C` must never travel as an unencoded `file://` URI,
 * because everything after `#` would be parsed as a URL fragment and silently dropped.
 */
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');
const childProcess = require('node:child_process');

const MAIN_APP_EXECUTION_LEVEL = 'asInvoker';
const TIMELINE_TOOL_EXE = 'TimelineTool_20260713.exe';
const TOOLS_SUBDIR = '小工具';
const CONVERTERS = Object.freeze({ jsonToExcel: 'json_to_excel.exe', excelToJson: 'excel_to_json.exe' });
const SIDECAR_SUBDIR = ['sidecars', 'timeline_tool'];
const REMINDER_TRACK_NAME = '完整操作提醒轨';
const PAUSE_TRACK_NAME = '自动暂停轨';
const MIN_PAUSE_GAP = 5;

function fileExists(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function isInsideAsar(p) {
  return String(p || '').split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'app.asar');
}

/**
 * Convert anything path-like to a native filesystem path WITHOUT losing `#…`.
 *  - properly encoded `file:///C:/x/%235-799-C.json` → `C:\x\#5-799-C.json`
 *  - raw, unencoded `file:///C:/x/#5-799-C.json` (the dangerous case) → kept intact, not truncated
 */
function toNativeFsPath(input) {
  if (input instanceof URL) return url.fileURLToPath(input);
  const s = String(input || '');
  if (/^file:/i.test(s)) {
    if (s.includes('#') || s.includes('?')) {
      // Unencoded fragment/query chars: strip the scheme manually; decode only valid %XX escapes.
      let rest = s.replace(/^file:(\/\/(localhost)?)?/i, '');
      if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
      rest = rest.replace(/(?:%[0-9A-Fa-f]{2})+/g, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
      return path.normalize(rest);
    }
    return url.fileURLToPath(s);
  }
  return path.resolve(s);
}

/** Throw if a value is a URI (or would lose data) instead of a native path. */
function assertNativePath(p) {
  const s = String(p || '');
  if (!s) throw new Error('empty path');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) throw new Error(`expected native filesystem path, got URI: ${s}`);
  return s;
}

/** Safe URL for renderer use (encodes `#` → `%23`). */
function safeFileUrl(p) { return url.pathToFileURL(path.resolve(p)).href; }

/** Windows-safe file name that keeps `#` (contract number) intact. */
function sanitizeFileName(name, fallback = 'timeline') {
  let s = String(name == null ? '' : name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!s) s = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = `_${s}`;
  return s.slice(0, 180);
}

/**
 * Locate TimelineTool exe + 小工具 converters in extraResources (or the dev tree).
 * @returns {{ ok, exePath, dir, toolsDir, converters: {jsonToExcel, excelToJson}, candidates }}
 */
function resolveTimelineTool(options = {}) {
  const resourcesPath = options.resourcesPath !== undefined ? options.resourcesPath : process.resourcesPath;
  const studioRoot = options.devRoot || path.resolve(__dirname, '..', '..');
  const exeName = options.exeName || TIMELINE_TOOL_EXE;
  const candidates = [];
  if (options.exePath) candidates.push(path.resolve(options.exePath));
  if (resourcesPath) candidates.push(path.join(resourcesPath, ...SIDECAR_SUBDIR, exeName));
  candidates.push(path.join(studioRoot, 'resources', ...SIDECAR_SUBDIR, exeName));
  candidates.push(path.join(studioRoot, 'vendor', ...SIDECAR_SUBDIR, exeName));
  for (const c of candidates) {
    if (isInsideAsar(c) || !fileExists(c)) continue;
    const dir = path.dirname(c);
    const toolsDir = path.join(dir, TOOLS_SUBDIR);
    const converters = {};
    for (const [k, f] of Object.entries(CONVERTERS)) { const p = path.join(toolsDir, f); converters[k] = fileExists(p) ? p : null; }
    return { ok: true, exePath: c, dir, toolsDir, converters, candidates };
  }
  return { ok: false, exePath: null, dir: null, toolsDir: null, converters: { jsonToExcel: null, excelToJson: null }, candidates };
}

function loadInterop() {
  try {
    // Optional: canonical serializer from the io layer (studio/src/io/timeline_interop.js).
    // eslint-disable-next-line global-require
    const m = require('../io/timeline_interop');
    return m && typeof m.toTimelineToolJson === 'function' ? m : null;
  } catch { return null; }
}

/**
 * Minimal dual-track TimelineTool document (used when the io-layer serializer is absent).
 * Track 1 = every node (reminders), Track 2 = auto-pause nodes only.
 */
function buildDualTrackDocument(nodes, opts = {}) {
  const sorted = (nodes || []).filter((n) => n && Number.isFinite(Number(n.frame)))
    .map((n) => ({ ...n, frame: Math.round(Number(n.frame)) })).sort((a, b) => a.frame - b.frame);
  const toNode = (n) => ({ frame: n.frame, name: n.label || n.name || '', note: n.note || '', ...(n.charId ? { char_id: n.charId } : {}), ...(n.action ? { action: n.action } : {}), auto_pause: !!n.autoPause });
  const pauses = sorted.filter((n) => n.autoPause);
  const warnings = [];
  for (let i = 1; i < pauses.length; i += 1) {
    const gap = pauses[i].frame - pauses[i - 1].frame;
    if (gap < MIN_PAUSE_GAP) warnings.push({ code: 'ADJACENT_PAUSE_LT_5F', frameA: pauses[i - 1].frame, frameB: pauses[i].frame, gap, advice: '建议配合划火柴/AFA过帧' });
  }
  return {
    name: opts.name || 'Mujica CC Studio',
    fps: 30,
    generator: 'mujica-cc-studio',
    tracks: [
      { name: REMINDER_TRACK_NAME, mode: 'follow', track_pause: false, nodes: sorted.map(toNode) },
      { name: PAUSE_TRACK_NAME, mode: 'follow', track_pause: true, nodes: pauses.map((n) => ({ ...toNode(n), auto_pause: true })) },
    ],
    warnings,
  };
}

/**
 * Export a TimelineTool JSON file and return its NATIVE path (never a file:// URI).
 * @param {Array|object} nodesOrDoc node list `{frame,label,autoPause?}` or a prebuilt document
 * @param {{ dir: string, fileName?: string, name?: string, naming?: object, toTimelineToolJson?: Function }} opts
 */
function exportTimelineToolJson(nodesOrDoc, opts = {}) {
  if (!opts.dir) throw new Error('exportTimelineToolJson requires opts.dir');
  const dir = toNativeFsPath(opts.dir);
  let doc;
  if (Array.isArray(nodesOrDoc)) {
    const serializer = opts.toTimelineToolJson || (opts.useInterop !== false && (loadInterop() || {}).toTimelineToolJson);
    doc = serializer ? serializer(nodesOrDoc, { name: opts.name, naming: opts.naming }) : buildDualTrackDocument(nodesOrDoc, opts);
  } else {
    doc = nodesOrDoc;
  }
  const base = sanitizeFileName(opts.fileName || opts.name || (doc && doc.name) || 'timeline');
  const fileName = /\.json$/i.test(base) ? base : `${base}.json`;
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
  if (!fileExists(filePath)) throw new Error(`export failed: ${filePath}`);
  return { path: filePath, fileName, document: doc, warnings: (doc && doc.warnings) || [] };
}

/** PowerShell single-quoted literal (safe for `#`, spaces, CJK, `$`). */
function psQuote(s) { return `'${String(s).replace(/'/g, "''")}'`; }

function buildRunAsCommand(exePath, args = [], cwd) {
  const parts = [`Start-Process -FilePath ${psQuote(exePath)}`, `-WorkingDirectory ${psQuote(cwd || path.dirname(exePath))}`, '-Verb RunAs'];
  if (args.length) parts.push(`-ArgumentList @(${args.map((a) => psQuote(`"${String(a).replace(/"/g, '\\"')}"`)).join(',')})`);
  return parts.join(' ');
}

/**
 * Launch TimelineTool (detached). `elevate:true` asks UAC for THIS external process only.
 * @returns {{ ok, elevated, command, args, pid? }}
 */
function launchTimelineTool(options = {}) {
  const spawnFn = options.spawnFn || childProcess.spawn;
  const resolved = options.exePath ? { exePath: options.exePath, dir: path.dirname(options.exePath) } : resolveTimelineTool(options);
  if (!resolved.exePath) return { ok: false, reason: 'not-found', candidates: resolved.candidates };
  const exePath = assertNativePath(toNativeFsPath(resolved.exePath));
  const cwd = path.dirname(exePath);
  const args = [];
  if (options.jsonPath && options.passFileArg) args.push(assertNativePath(toNativeFsPath(options.jsonPath)));
  if (options.elevate) {
    const command = buildRunAsCommand(exePath, args, cwd);
    const psArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
    const child = spawnFn('powershell.exe', psArgs, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    if (child && child.unref) child.unref();
    return { ok: true, elevated: true, command: 'powershell.exe', args: psArgs, psCommand: command, pid: child && child.pid };
  }
  const child = spawnFn(exePath, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
  if (child && child.unref) child.unref();
  return { ok: true, elevated: false, command: exePath, args, pid: child && child.pid };
}

/** Run a 小工具 converter (json_to_excel / excel_to_json) with native-path args. */
function launchConverter(kind, inputPath, options = {}) {
  const spawnFn = options.spawnFn || childProcess.spawn;
  const resolved = options.resolved || resolveTimelineTool(options);
  const exe = resolved.converters && resolved.converters[kind];
  if (!exe) return { ok: false, reason: 'converter-not-found', kind };
  const args = inputPath ? [assertNativePath(toNativeFsPath(inputPath))] : [];
  const child = spawnFn(exe, args, { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false });
  if (child && child.unref) child.unref();
  return { ok: true, command: exe, args, pid: child && child.pid };
}

/** Guard for packaging config: the main app must never request admin (breaks UIPI drag-drop). */
function assertAsInvoker(builderConfig = {}) {
  const level = (builderConfig.win && builderConfig.win.requestedExecutionLevel) || builderConfig.requestedExecutionLevel || MAIN_APP_EXECUTION_LEVEL;
  if (level !== MAIN_APP_EXECUTION_LEVEL) throw new Error(`main app must stay ${MAIN_APP_EXECUTION_LEVEL} (got ${level}); elevate only the external TimelineTool`);
  return true;
}

module.exports = {
  MAIN_APP_EXECUTION_LEVEL,
  TIMELINE_TOOL_EXE,
  TOOLS_SUBDIR,
  CONVERTERS,
  REMINDER_TRACK_NAME,
  PAUSE_TRACK_NAME,
  toNativeFsPath,
  assertNativePath,
  safeFileUrl,
  sanitizeFileName,
  resolveTimelineTool,
  buildDualTrackDocument,
  exportTimelineToolJson,
  psQuote,
  buildRunAsCommand,
  launchTimelineTool,
  launchConverter,
  assertAsInvoker,
};
