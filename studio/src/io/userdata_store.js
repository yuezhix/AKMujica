'use strict';
/**
 * Local user-data store for Mujica CC Studio (portable, crash-safe).
 *
 * Layout under rootDir:
 *   accounts.json, settings.json, playbooks/<name>.json, akpacks/<name>.akpack
 *
 * Writes are atomic: temp file in the same directory -> fsync -> previous good
 * file kept as `<file>.bak` -> rename over the target. Reads fall back to
 * `.bak` when the main file is missing/corrupt.
 *
 * Also: %TEMP%/archive-extraction guard and '#'-safe path/URL helpers
 * (a raw `file:///…/#5/…` string would silently drop everything after '#').
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const url = require('url');
const crypto = require('crypto');
const { createAkpack, parseAkpack } = require('./akpack');

function codedError(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

// ---------------------------------------------------------------------------
// Atomic JSON I/O
// ---------------------------------------------------------------------------

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from, to) {
  // Windows: AV scanners / indexers can briefly lock the target (EPERM/EBUSY/EACCES).
  let lastErr;
  for (let attempt = 0; attempt < 8; attempt++) {
    try { fs.renameSync(from, to); return; } catch (e) {
      lastErr = e;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break;
      sleepSync(15 * (attempt + 1));
    }
  }
  throw lastErr;
}

function fsyncDir(dir) {
  if (process.platform === 'win32') return; // directories cannot be fsync'd on Windows
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch (_) { /* best effort */ }
}

function isValidJsonFile(file) {
  try { JSON.parse(stripBom(fs.readFileSync(file, 'utf8'))); return true; } catch (_) { return false; }
}

function stripBom(s) { return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s; }

/**
 * Atomically write bytes. When `backup` (default true) and the existing target
 * is good (for JSON: parseable), it is copied to `<file>.bak` first.
 */
function writeFileAtomic(file, data, opts = {}) {
  const target = path.resolve(toNativePath(file));
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (opts.backup !== false && fs.existsSync(target)) {
      const good = opts.validate ? opts.validate(target) : true;
      if (good) fs.copyFileSync(target, target + '.bak');
    }
    renameWithRetry(tmp, target);
    fsyncDir(dir);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw e;
  }
  return target;
}

function writeJsonAtomic(file, obj, opts = {}) {
  const text = JSON.stringify(obj, null, opts.space === undefined ? 2 : opts.space);
  if (text === undefined) throw codedError('INVALID_JSON_VALUE', 'writeJsonAtomic: 值无法序列化为 JSON');
  return writeFileAtomic(file, text + '\n', { backup: opts.backup, validate: isValidJsonFile });
}

/**
 * Read JSON; when the main file is missing/corrupt fall back to `.bak`.
 * @returns {{ data, source:'main'|'bak'|'fallback', recovered:boolean, error?:Error }}
 *          `opts.restore` rewrites the main file from the backup after recovery.
 */
function readJsonWithRecovery(file, opts = {}) {
  const target = path.resolve(toNativePath(file));
  let mainErr = null;
  try {
    return { data: JSON.parse(stripBom(fs.readFileSync(target, 'utf8'))), source: 'main', recovered: false };
  } catch (e) { mainErr = e; }
  const bak = target + '.bak';
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(bak, 'utf8')));
    if (opts.restore) {
      // preserve the corrupt file for diagnostics, then restore without overwriting the good .bak
      if (fs.existsSync(target)) { try { fs.copyFileSync(target, target + '.corrupt'); } catch (_) { /* ignore */ } }
      writeFileAtomic(target, fs.readFileSync(bak), { backup: false });
    }
    return { data, source: 'bak', recovered: true, error: mainErr };
  } catch (_) {
    if ('fallback' in opts) return { data: opts.fallback, source: 'fallback', recovered: false, error: mainErr };
    if (mainErr.code === 'ENOENT') throw codedError('ENOENT', `文件不存在：${target}`);
    throw codedError('CORRUPT_JSON', `JSON 已损坏且无可用备份：${target}（${mainErr.message}）`, { cause: mainErr });
  }
}

// ---------------------------------------------------------------------------
// File names & paths ('#'-safe)
// ---------------------------------------------------------------------------

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Make a safe single path segment. Keeps '#', Chinese, spaces; replaces \ / : * ? " < > | and control chars. */
function sanitizeFileName(name, opts = {}) {
  let s = String(name == null ? '' : name).normalize('NFC');
  s = s.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, opts.replacement || '_');
  s = s.replace(/[. ]+$/g, '').replace(/^\s+/, '');
  if (s === '' || s === '.' || s === '..') s = '_';
  if (WIN_RESERVED.test(s)) s = '_' + s;
  if (Buffer.byteLength(s, 'utf8') > 200) {
    while (Buffer.byteLength(s, 'utf8') > 200) s = s.slice(0, -1);
  }
  return s;
}

/** file: URL or mixed-separator path -> native absolute-capable path. Keeps '#'. */
function toNativePath(p) {
  if (p instanceof URL) return url.fileURLToPath(p);
  if (typeof p !== 'string') throw codedError('INVALID_PATH', '路径必须是字符串');
  if (/^file:/i.test(p)) {
    const u = new URL(p);
    if (u.hash) throw codedError('PATH_FRAGMENT_LOSS', `file URL 含未编码的 '#'，"${u.hash}" 会被当作片段丢弃：${p}`);
    return url.fileURLToPath(u);
  }
  return path.normalize(p);
}

/** Absolute path -> file URL with '#', '%', '?', spaces percent-encoded (e.g. #5 -> %235). */
function safeFileUrl(p) {
  return url.pathToFileURL(path.resolve(toNativePath(p))).href;
}

/** Throw PATH_FRAGMENT_LOSS if converting `p` to a URL and back would lose data. Returns safe href. */
function assertNoFragmentLoss(p) {
  const native = path.resolve(toNativePath(p));
  const href = url.pathToFileURL(native).href;
  const u = new URL(href);
  const back = url.fileURLToPath(u);
  if (u.hash || path.resolve(back) !== native) {
    throw codedError('PATH_FRAGMENT_LOSS', `路径转换为 URL 时发生截断：${native} -> ${back}`);
  }
  return href;
}

// ---------------------------------------------------------------------------
// Temp-directory guard (running from %TEMP% / inside an archive viewer)
// ---------------------------------------------------------------------------

function normWin(p) {
  if (!p) return '';
  let s = String(p).replace(/\//g, '\\');
  s = path.win32.normalize(s);
  s = s.replace(/\\+$/, '');
  return s.toLowerCase();
}

function isInside(child, parent) {
  if (!child || !parent) return false;
  return child === parent || child.startsWith(parent + '\\');
}

function realOrSelf(p) {
  try { return fs.realpathSync.native(p); } catch (_) { return p; }
}

const ARCHIVE_SEGMENT_PATTERNS = [
  { re: /^rar\$ex/i, what: 'WinRAR 临时解压目录 (Rar$EX…)' },
  { re: /^rar\$di/i, what: 'WinRAR 临时目录 (Rar$DI…)' },
  { re: /^7z[a-z][0-9a-f]{2,}$/i, what: '7-Zip 临时解压目录 (7z…)' },
  { re: /^temp\d+_.+\.zip$/i, what: 'Windows 资源管理器 zip 临时目录 (Temp1_*.zip)' },
  { re: /^bandizip/i, what: 'Bandizip 临时目录' },
];

/**
 * @param {string} execPath  usually process.execPath / app exe path
 * @param {object} [opts]    { tmpDir, env }
 * @returns {{ blocked:boolean, reason:string|null, matched?:string }}
 */
function checkTempDirectoryGuard(execPath, opts = {}) {
  if (!execPath) return { blocked: false, reason: null };
  const env = opts.env || process.env;
  const roots = new Set();
  const addRoot = (r) => { if (r) { roots.add(normWin(r)); roots.add(normWin(realOrSelf(r))); } };
  addRoot(opts.tmpDir);
  addRoot(os.tmpdir());
  addRoot(env.TEMP);
  addRoot(env.TMP);
  if (env.LOCALAPPDATA) addRoot(path.win32.join(env.LOCALAPPDATA, 'Temp'));
  roots.delete('');
  const candidates = [...new Set([normWin(execPath), normWin(realOrSelf(execPath))])];
  const advice = '请先把整个压缩包完整解压到普通目录（例如 D:\\Games\\MujicaStudio），再从该目录启动；在临时目录中运行会导致数据丢失。';
  for (const c of candidates) {
    for (const seg of c.split('\\')) {
      const hit = ARCHIVE_SEGMENT_PATTERNS.find((p) => p.re.test(seg));
      if (hit) return { blocked: true, reason: `检测到程序正在 ${hit.what} 中运行（压缩包内直接打开）。${advice}`, matched: seg };
    }
    for (const r of roots) {
      if (isInside(c, r)) return { blocked: true, reason: `检测到程序位于系统临时目录 ${r} 中。${advice}`, matched: r };
    }
  }
  return { blocked: false, reason: null };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function createUserdataStore(rootDir) {
  if (!rootDir) throw codedError('INVALID_ROOT', 'createUserdataStore 需要 rootDir');
  const root = path.resolve(toNativePath(rootDir));
  fs.mkdirSync(root, { recursive: true });

  function resolve(rel) {
    if (typeof rel !== 'string' || !rel) throw codedError('INVALID_PATH', '相对路径不能为空');
    if (path.isAbsolute(rel) || path.win32.isAbsolute(rel)) throw codedError('PATH_OUTSIDE_ROOT', `只允许相对路径：${rel}`);
    const full = path.resolve(root, rel.replace(/[\\/]+/g, path.sep));
    const relCheck = path.relative(root, full);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw codedError('PATH_OUTSIDE_ROOT', `路径越出数据目录：${rel}`);
    return full;
  }
  function readJson(rel, fallback) {
    const r = readJsonWithRecovery(resolve(rel), { fallback });
    return r.data;
  }
  function writeJson(rel, obj) { return writeJsonAtomic(resolve(rel), obj); }
  function exists(rel) { return fs.existsSync(resolve(rel)); }
  function remove(rel) {
    const f = resolve(rel);
    for (const p of [f, f + '.bak']) { try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  }
  function listDir(sub, ext) {
    const dir = resolve(sub);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return names.filter((n) => n.toLowerCase().endsWith(ext) && !n.startsWith('.')).map((n) => n.slice(0, -ext.length)).sort();
  }
  const playbookRel = (name) => path.join('playbooks', sanitizeFileName(String(name).replace(/\.json$/i, '')) + '.json');
  const akpackRel = (name) => path.join('akpacks', sanitizeFileName(String(name).replace(/\.akpack$/i, '')) + '.akpack');

  return {
    root,
    resolve,
    readJson,
    writeJson,
    exists,
    remove,
    readAccounts: (fallback = { accounts: [] }) => readJson('accounts.json', fallback),
    writeAccounts: (obj) => writeJson('accounts.json', obj),
    readSettings: (fallback = {}) => readJson('settings.json', fallback),
    writeSettings: (obj) => writeJson('settings.json', obj),
    updateSettings(patch) {
      const next = Object.assign({}, readJson('settings.json', {}), patch);
      writeJson('settings.json', next);
      return next;
    },
    listPlaybooks: () => listDir('playbooks', '.json'),
    playbookPath: (name) => resolve(playbookRel(name)),
    readPlaybook: (name, fallback = null) => readJson(playbookRel(name), fallback),
    writePlaybook: (name, obj) => writeJson(playbookRel(name), obj),
    deletePlaybook: (name) => remove(playbookRel(name)),
    listAkpacks: () => listDir('akpacks', '.akpack'),
    akpackPath: (name) => resolve(akpackRel(name)),
    /** Accepts a Buffer from createAkpack or a content object (packed with opts). */
    writeAkpack(name, packOrContent, opts = {}) {
      const buf = Buffer.isBuffer(packOrContent) ? packOrContent : createAkpack(packOrContent, opts);
      parseAkpack(buf); // never persist an invalid/privacy-violating pack
      return writeFileAtomic(resolve(akpackRel(name)), buf, { validate: (f) => { try { parseAkpack(fs.readFileSync(f)); return true; } catch (_) { return false; } } });
    },
    readAkpack(name) {
      const f = resolve(akpackRel(name));
      try { return parseAkpack(fs.readFileSync(f)); } catch (e) {
        if (fs.existsSync(f + '.bak')) return parseAkpack(fs.readFileSync(f + '.bak'));
        throw e;
      }
    },
    deleteAkpack: (name) => remove(akpackRel(name)),
  };
}

module.exports = {
  createUserdataStore,
  writeFileAtomic,
  writeJsonAtomic,
  readJsonWithRecovery,
  checkTempDirectoryGuard,
  sanitizeFileName,
  toNativePath,
  safeFileUrl,
  assertNoFragmentLoss,
};
