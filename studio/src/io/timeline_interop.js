'use strict';
/**
 * Timeline interop for Mujica CC Studio.
 *
 * Canonical node shape: { frame:int>=0, label:string, charId?, action?, autoPause?:true, note? }
 *
 * - TimelineTool (Arknights Timeline Tool, 30 FPS) dual-track JSON
 *     track 1 "完整操作提醒轨": every node (reminders; auto pause OFF so it never double-pauses)
 *     track 2 "自动暂停轨"     : only autoPause nodes, auto_pause:true, track pause ON
 *   (README: 相距 5 帧以内的连续暂停点容易漏掉后一个节点 -> checkAdjacentPauses)
 * - naming_config.json-compatible preset file names (合约攻略 -> #5-799-C-<编队>-2轨-<时间戳>)
 * - ArkTimelinePlanner `.arkpart.json` sections (friendly / enemy / overview)
 * - CSV / TSV with UTF-8 BOM
 */

const FPS = 30;
const FULL_TRACK_NAME = '完整操作提醒轨';
const PAUSE_TRACK_NAME = '自动暂停轨';
const TIMELINE_TOOL_FORMAT = 'arknights-timeline-tool';
const ARKPART_FORMAT = 'ark-timeline-section';
const ARKPART_SECTIONS = Object.freeze(['friendly', 'enemy', 'overview']);
const PLANNER_EVENT_TYPES = Object.freeze({
  deploy: { label: '部署', side: 'friendly', twoTimes: false },
  retreat: { label: '撤退', side: 'friendly', twoTimes: false },
  skill_start: { label: '技能开始', side: 'friendly', twoTimes: false },
  skill_end: { label: '技能结束', side: 'friendly', twoTimes: false },
  friendly_attack: { label: '我方攻击', side: 'friendly', twoTimes: true },
  enemy_attack: { label: '敌方攻击', side: 'enemy', twoTimes: true },
  control_start: { label: '进入控制', side: 'enemy', twoTimes: false },
  control_end: { label: '脱离控制', side: 'enemy', twoTimes: false },
});
const ADJACENT_PAUSE_ADVICE = '相邻自动暂停点间隔过近（<5 帧），后一个暂停点容易被漏掉：请合并暂停点、拉开间隔并留足提前量，近距离操作改用划火柴/AFA 等工具精确过帧。';

const DEFAULT_NAMING_CONFIG = Object.freeze({
  enabled: true,
  default_preset: '合约攻略',
  presets: [
    { name: '极简', fields: [
      { label: '名称', hint: '', default: '', allow_empty: false },
      { label: '轨道数', hint: '', default: 'AUTO_TRACKS', allow_empty: true },
      { label: '时间戳', hint: '', default: 'AUTO_TIMESTAMP', allow_empty: false },
    ] },
    { name: '日常少人', fields: [
      { label: '活动名称', hint: '', default: '', allow_empty: false },
      { label: '流派', hint: '常规队、自忍等', default: '', allow_empty: true },
      { label: '轨道数', hint: '', default: 'AUTO_TRACKS', allow_empty: true },
      { label: '时间戳', hint: '', default: 'AUTO_TIMESTAMP', allow_empty: false },
    ] },
    { name: '合约攻略', fields: [
      { label: '合约编号', hint: '#5即第五次合约', default: '#5', allow_empty: false },
      { label: '分数', hint: '', default: '799', allow_empty: false },
      { label: '打法', hint: 'C永控解，K强杀解', default: 'C', allow_empty: false },
      { label: '编队编号', hint: '', default: '', allow_empty: false },
      { label: '轨道数', hint: '', default: 'AUTO_TRACKS', allow_empty: true },
      { label: '时间戳', hint: '', default: 'AUTO_TIMESTAMP', allow_empty: false },
    ] },
  ],
});

function codedError(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function clone(v) { return JSON.parse(JSON.stringify(v)); }
function parseMaybeJson(v, what) {
  if (Buffer.isBuffer(v)) v = v.toString('utf8');
  if (typeof v === 'string') {
    const t = v.charCodeAt(0) === 0xfeff ? v.slice(1) : v;
    try { return JSON.parse(t); } catch (e) { throw codedError('INVALID_JSON', `${what} 不是有效 JSON：${e.message}`); }
  }
  return v;
}
function truthy(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return /^(true|1|yes|y|是|√|✓|on)$/i.test(v.trim());
  return false;
}

/** Parse frame from int, "123", "4:05" (sec:ff), "4s05f". */
function parseFrame(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/：/g, ':');
  if (/^\d+$/.test(s)) return Number(s);
  let m;
  if ((m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(s))) { if (+m[2] > 59 || +m[3] >= FPS) return null; return (+m[1] * 60 + +m[2]) * FPS + +m[3]; }
  if ((m = /^(\d+):(\d{1,2})$/.exec(s))) { if (+m[2] >= FPS) return null; return +m[1] * FPS + +m[2]; }
  if ((m = /^(\d+)(?:s|秒)(?:(\d{1,2})(?:f|帧))?$/i.exec(s))) { const ff = m[2] ? +m[2] : 0; if (ff >= FPS) return null; return +m[1] * FPS + ff; }
  return null;
}

/** Canonicalize a node; throws INVALID_NODE on bad frame. */
function normalizeNode(n, index = 0) {
  if (!isObj(n)) throw codedError('INVALID_NODE', `节点 #${index} 必须是对象`);
  const frame = parseFrame(n.frame);
  if (frame === null) throw codedError('INVALID_NODE', `节点 #${index} 的 frame 无效：${JSON.stringify(n.frame)}`);
  const out = { frame, label: n.label == null ? '' : String(n.label) };
  for (const k of ['charId', 'action', 'note']) {
    if (n[k] !== undefined && n[k] !== null && String(n[k]) !== '') out[k] = String(n[k]);
  }
  if (truthy(n.autoPause)) out.autoPause = true;
  return out;
}
function normalizeNodes(nodes) {
  if (!Array.isArray(nodes)) throw codedError('INVALID_NODES', 'nodes 必须是数组');
  return nodes.map(normalizeNode);
}
function sortNodes(nodes) {
  return nodes.map((n, i) => [n, i]).sort((a, b) => a[0].frame - b[0].frame || a[1] - b[1]).map((x) => x[0]);
}

// ---------------------------------------------------------------------------
// Adjacent pause check
// ---------------------------------------------------------------------------

function checkAdjacentPauses(nodes, opts = {}) {
  const minGap = Number.isFinite(opts.minGap) ? opts.minGap : 5;
  const pauses = sortNodes(normalizeNodes(nodes).filter((n) => n.autoPause));
  const warnings = [];
  for (let i = 1; i < pauses.length; i++) {
    const a = pauses[i - 1];
    const b = pauses[i];
    const gap = b.frame - a.frame;
    if (gap < minGap) {
      warnings.push({
        code: 'ADJACENT_PAUSE_LT_5F',
        frameA: a.frame,
        frameB: b.frame,
        gap,
        minGap,
        labelA: a.label,
        labelB: b.label,
        message: `自动暂停点 ${a.frame}f「${a.label}」与 ${b.frame}f「${b.label}」仅相隔 ${gap} 帧`,
        advice: ADJACENT_PAUSE_ADVICE,
      });
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Naming presets (naming_config.json compatible)
// ---------------------------------------------------------------------------

function loadNamingConfig(obj) {
  if (obj === undefined || obj === null) return clone(DEFAULT_NAMING_CONFIG);
  const cfg = parseMaybeJson(obj, 'naming_config');
  if (!isObj(cfg)) throw codedError('INVALID_NAMING_CONFIG', 'naming_config 必须是对象');
  const out = {
    enabled: cfg.enabled === undefined ? true : !!cfg.enabled,
    default_preset: typeof cfg.default_preset === 'string' && cfg.default_preset ? cfg.default_preset : DEFAULT_NAMING_CONFIG.default_preset,
    presets: [],
  };
  const presets = Array.isArray(cfg.presets) ? cfg.presets : clone(DEFAULT_NAMING_CONFIG.presets);
  for (const [i, p] of presets.entries()) {
    if (!isObj(p) || typeof p.name !== 'string' || !p.name.trim()) throw codedError('INVALID_NAMING_CONFIG', `presets[${i}] 缺少 name`);
    if (!Array.isArray(p.fields)) throw codedError('INVALID_NAMING_CONFIG', `presets[${i}].fields 必须是数组`);
    out.presets.push({
      name: p.name,
      fields: p.fields.map((f, j) => {
        if (!isObj(f) || typeof f.label !== 'string' || !f.label) throw codedError('INVALID_NAMING_CONFIG', `presets[${i}].fields[${j}] 缺少 label`);
        return { label: f.label, hint: f.hint == null ? '' : String(f.hint), default: f.default == null ? '' : String(f.default), allow_empty: !!f.allow_empty };
      }),
    });
  }
  if (!out.presets.some((p) => p.name === out.default_preset) && out.presets.length) out.default_preset = out.presets[0].name;
  return out;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function formatTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
/** Remove characters Windows forbids in file names. Keeps '#'. */
function cleanNamePart(s) {
  return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
}

/**
 * Build a file/timeline name from a preset.
 * @param {string} presetName  e.g. '合约攻略' (falsy -> config.default_preset)
 * @param {object} values      { [fieldLabel]: value }
 * @param {object} [config]    naming_config.json-shaped (defaults embedded)
 * @param {object} [opts]      { tracks=2, now=Date, separator='-' }
 */
function buildPresetName(presetName, values = {}, config, opts = {}) {
  const cfg = loadNamingConfig(config);
  const name = presetName || cfg.default_preset;
  const preset = cfg.presets.find((p) => p.name === name);
  if (!preset) throw codedError('NAMING_PRESET_NOT_FOUND', `未找到命名预设「${name}」`);
  const sep = opts.separator == null ? '-' : String(opts.separator);
  const tracks = Number.isInteger(opts.tracks) ? opts.tracks : 2;
  const parts = [];
  const missing = [];
  for (const f of preset.fields) {
    let v = values && values[f.label] !== undefined && values[f.label] !== null ? String(values[f.label]) : f.default;
    if (v === 'AUTO_TRACKS') v = `${tracks}轨`;
    else if (v === 'AUTO_TIMESTAMP') v = formatTimestamp(opts.now || new Date());
    v = cleanNamePart(v);
    if (!v) {
      if (!f.allow_empty) missing.push(f.label);
      continue;
    }
    parts.push(v);
  }
  if (missing.length) throw codedError('NAMING_FIELD_REQUIRED', `命名字段不能为空：${missing.join('、')}`, { fields: missing });
  return parts.join(sep);
}

// ---------------------------------------------------------------------------
// TimelineTool dual-track JSON
// ---------------------------------------------------------------------------

function nodeToToolNode(n, autoPause) {
  const out = { frame: n.frame, name: n.label, auto_pause: !!autoPause };
  if (n.charId) out.char_id = n.charId;
  if (n.action) out.action = n.action;
  if (n.note) out.note = n.note;
  return out;
}

/**
 * @param {Array} nodes
 * @param {object} [opts] { name, naming:{ preset, values, config }, now, minGap }
 * @returns TimelineTool JSON object; non-enumerable `warnings` (also not serialized).
 */
function toTimelineToolJson(nodes, opts = {}) {
  const list = sortNodes(normalizeNodes(nodes));
  const pauses = list.filter((n) => n.autoPause);
  const tracks = [
    { name: FULL_TRACK_NAME, mode: 'align', track_pause: false, nodes: list.map((n) => nodeToToolNode(n, false)) },
    { name: PAUSE_TRACK_NAME, mode: 'align', track_pause: true, nodes: pauses.map((n) => nodeToToolNode(n, true)) },
  ];
  let name = opts.name || '';
  if (opts.naming) {
    name = buildPresetName(opts.naming.preset, opts.naming.values || {}, opts.naming.config, { tracks: tracks.length, now: opts.now });
  }
  const json = {
    format: TIMELINE_TOOL_FORMAT,
    version: 1,
    fps: FPS,
    name: name || '未命名时间轴',
    created_at: new Date(opts.now || Date.now()).toISOString(),
    tracks,
  };
  const warnings = checkAdjacentPauses(list, { minGap: opts.minGap });
  Object.defineProperty(json, 'warnings', { value: warnings, enumerable: false, writable: true, configurable: true });
  return json;
}

function toolNodeToNode(t, i) {
  if (!isObj(t)) throw codedError('INVALID_NODE', `轨道节点 #${i} 必须是对象`);
  return normalizeNode({
    frame: t.frame !== undefined ? t.frame : (t.time_frames !== undefined ? t.time_frames : t.frames),
    label: t.name !== undefined ? t.name : (t.label !== undefined ? t.label : t.text),
    charId: t.char_id !== undefined ? t.char_id : t.charId,
    action: t.action,
    note: t.note,
    autoPause: t.auto_pause !== undefined ? t.auto_pause : t.autoPause,
  }, i);
}

function fromTimelineToolJson(input) {
  const json = parseMaybeJson(input, 'TimelineTool JSON');
  const tracks = Array.isArray(json) ? json : (isObj(json) && Array.isArray(json.tracks) ? json.tracks : null);
  if (!tracks) throw codedError('INVALID_TIMELINE_TOOL_JSON', 'TimelineTool JSON 缺少 tracks');
  const nodesOf = (t) => (isObj(t) && Array.isArray(t.nodes) ? t.nodes : (isObj(t) && Array.isArray(t.items) ? t.items : []));
  if (!tracks.length) return [];
  const full = tracks.find((t) => isObj(t) && t.name === FULL_TRACK_NAME)
    || tracks.reduce((best, t) => (nodesOf(t).length > nodesOf(best).length ? t : best), tracks[0]);
  const pauseTracks = tracks.filter((t) => t !== full && isObj(t) && (t.name === PAUSE_TRACK_NAME || t.track_pause));
  const pauseKeys = new Set();
  for (const t of pauseTracks) for (const [i, n] of nodesOf(t).entries()) {
    const nn = toolNodeToNode(n, i);
    if (nn.autoPause || t.track_pause || t.name === PAUSE_TRACK_NAME) pauseKeys.add(`${nn.frame}|${nn.label}`);
  }
  const nodes = nodesOf(full).map((n, i) => {
    const nn = toolNodeToNode(n, i);
    if (pauseKeys.has(`${nn.frame}|${nn.label}`)) { nn.autoPause = true; pauseKeys.delete(`${nn.frame}|${nn.label}`); }
    return nn;
  });
  // Pause-only nodes that were missing from the full track.
  for (const t of pauseTracks) for (const [i, n] of nodesOf(t).entries()) {
    const nn = toolNodeToNode(n, i);
    const key = `${nn.frame}|${nn.label}`;
    if (pauseKeys.has(key)) { nn.autoPause = true; nodes.push(nn); pauseKeys.delete(key); }
  }
  return sortNodes(nodes);
}

// ---------------------------------------------------------------------------
// ArkTimelinePlanner .arkpart.json
// ---------------------------------------------------------------------------

function defaultTypeFor(node, section) {
  if (node.action && PLANNER_EVENT_TYPES[node.action]) return node.action;
  return section === 'enemy' ? 'enemy_attack' : 'skill_start';
}

function nodesToPlannerState(nodes, section) {
  const list = sortNodes(normalizeNodes(nodes));
  const friendlies = new Map();
  const enemies = new Map();
  const events = list.map((n, i) => {
    const type = defaultTypeFor(n, section);
    const def = PLANNER_EVENT_TYPES[type];
    const actorId = n.charId || (def.side === 'enemy' ? 'E1' : 'F1');
    (def.side === 'enemy' ? enemies : friendlies).set(actorId, { id: actorId, name: actorId });
    const ev = { id: 'ev' + (i + 1), type, actorId };
    if (def.twoTimes) { ev.startFrames = n.frame; ev.hitFrames = null; } else ev.timeFrames = n.frame;
    ev.note = n.label;
    ev.mujicaNode = clone(n);
    return ev;
  });
  return { friendlies: [...friendlies.values()], enemies: [...enemies.values()], events };
}

/**
 * @param {Array|object} nodesOrState  canonical nodes, or a planner state { friendlies, enemies, events, ... }
 * @param {'friendly'|'enemy'|'overview'} section
 */
function toArkpart(nodesOrState, section, opts = {}) {
  if (!ARKPART_SECTIONS.includes(section)) throw codedError('INVALID_SECTION', `未知导出栏目：${section}`);
  const st = Array.isArray(nodesOrState) ? nodesToPlannerState(nodesOrState, section) : clone(nodesOrState || {});
  const friendlies = Array.isArray(st.friendlies) ? st.friendlies : [];
  const enemies = Array.isArray(st.enemies) ? st.enemies : [];
  const events = Array.isArray(st.events) ? st.events : [];
  const sideOf = (e) => (PLANNER_EVENT_TYPES[e.type] ? PLANNER_EVENT_TYPES[e.type].side : null);
  let data;
  if (section === 'friendly') data = { friendlies, events: events.filter((e) => sideOf(e) === 'friendly') };
  else if (section === 'enemy') data = { enemies, events: events.filter((e) => sideOf(e) === 'enemy') };
  else data = Object.assign({ name: opts.name || st.name || '', settings: st.settings || {} }, st, { friendlies, enemies, events });
  return { format: ARKPART_FORMAT, formatVersion: 1, section, exportedAt: new Date(opts.now || Date.now()).toISOString(), data };
}

function eventToNode(ev, i) {
  if (isObj(ev.mujicaNode)) return normalizeNode(ev.mujicaNode, i);
  const def = PLANNER_EVENT_TYPES[ev.type];
  const frame = ev.timeFrames != null ? ev.timeFrames : ev.startFrames;
  const node = { frame: Math.max(0, Math.round(Number(frame) || 0)), label: ev.note || (def ? def.label : String(ev.type || '')), action: ev.type };
  if (ev.actorId) node.charId = ev.actorId;
  if (ev.hitFrames != null && ev.hitFrames !== ev.startFrames) node.note = `hit@${ev.hitFrames}`;
  return normalizeNode(node, i);
}

/** @returns {{ section, formatVersion, exportedAt, data, nodes }} */
function fromArkpart(input, expectedSection) {
  const json = parseMaybeJson(input, 'arkpart');
  if (!isObj(json) || json.format !== ARKPART_FORMAT) throw codedError('INVALID_ARKPART', `不是 ${ARKPART_FORMAT} 文件`);
  if (!ARKPART_SECTIONS.includes(json.section)) throw codedError('INVALID_SECTION', `未知栏目：${json.section}`);
  if (expectedSection && json.section !== expectedSection) throw codedError('SECTION_MISMATCH', '文件所属栏目与目标栏目不一致，不能导入');
  if (!Number.isInteger(json.formatVersion) || json.formatVersion > 1) throw codedError('UNSUPPORTED_VERSION', `不支持的 formatVersion ${json.formatVersion}`);
  const data = isObj(json.data) ? json.data : {};
  if (json.section === 'friendly' && !Array.isArray(data.friendlies)) throw codedError('INVALID_ARKPART', '我方导入文件缺少干员数据');
  if (json.section === 'enemy' && !Array.isArray(data.enemies)) throw codedError('INVALID_ARKPART', '敌方导入文件缺少敌人数据');
  if (json.section === 'overview' && !(Array.isArray(data.friendlies) && Array.isArray(data.enemies) && Array.isArray(data.events))) {
    throw codedError('INVALID_ARKPART', '综合导入文件缺少完整的我方、敌方或事件数据');
  }
  const events = Array.isArray(data.events) ? data.events.filter(isObj) : [];
  const nodes = sortNodes(events.map(eventToNode));
  return { section: json.section, formatVersion: json.formatVersion, exportedAt: json.exportedAt || null, data, nodes };
}

// ---------------------------------------------------------------------------
// CSV / TSV
// ---------------------------------------------------------------------------

const CSV_COLUMNS = ['frame', 'label', 'charId', 'action', 'autoPause', 'note'];
const HEADER_ALIASES = {
  frame: 'frame', frames: 'frame', '帧': 'frame', '帧数': 'frame', '时间': 'frame', time: 'frame',
  label: 'label', name: 'label', '名称': 'label', '节点': 'label', '节点名称': 'label',
  charid: 'charId', char_id: 'charId', '干员': 'charId', operator: 'charId',
  action: 'action', '动作': 'action', '操作': 'action', type: 'action',
  autopause: 'autoPause', auto_pause: 'autoPause', '自动暂停': 'autoPause', pause: 'autoPause',
  note: 'note', '备注': 'note', notes: 'note',
};

function quoteCell(v, delimiter) {
  const s = v === undefined || v === null ? '' : String(v);
  if (s === '' ) return '';
  if (s.includes(delimiter) || /["\r\n]/.test(s) || /^\s|\s$/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function toCsv(nodes, opts = {}) {
  const delimiter = opts.delimiter === '\t' ? '\t' : (opts.delimiter || ',');
  const bom = opts.bom !== false;
  const eol = opts.eol || '\r\n';
  const list = normalizeNodes(nodes);
  const lines = [CSV_COLUMNS.join(delimiter)];
  for (const n of list) {
    lines.push(CSV_COLUMNS.map((c) => {
      if (c === 'autoPause') return n.autoPause ? 'true' : '';
      return quoteCell(n[c], delimiter);
    }).join(delimiter));
  }
  return (bom ? '\ufeff' : '') + lines.join(eol) + eol;
}

function detectDelimiter(text) {
  let inQ = false; let tabs = 0; let commas = 0; let semis = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') inQ = !inQ;
    else if (!inQ && (ch === '\n' || ch === '\r')) break;
    else if (!inQ && ch === '\t') tabs++;
    else if (!inQ && ch === ',') commas++;
    else if (!inQ && ch === ';') semis++;
  }
  if (tabs > 0 && tabs >= commas) return '\t';
  if (commas === 0 && semis > 0) return ';';
  return ',';
}

function parseDelimited(text, delimiter) {
  const rows = [];
  let row = []; let cell = ''; let inQ = false; let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      cell += ch; i++; continue;
    }
    if (ch === '"' && cell === '') { inQ = true; i++; continue; }
    if (ch === delimiter) { row.push(cell); cell = ''; i++; continue; }
    if (ch === '\r' || ch === '\n') {
      row.push(cell); rows.push(row); row = []; cell = '';
      if (ch === '\r' && text[i + 1] === '\n') i++;
      i++; continue;
    }
    cell += ch; i++;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

function fromCsv(text, opts = {}) {
  if (Buffer.isBuffer(text)) text = text.toString('utf8');
  if (typeof text !== 'string') throw codedError('INVALID_CSV', 'fromCsv 需要字符串');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const delimiter = opts.delimiter || detectDelimiter(text);
  const rows = parseDelimited(text, delimiter);
  if (!rows.length) return [];
  let columns = CSV_COLUMNS;
  let start = 0;
  const first = rows[0].map((c) => c.trim());
  if (parseFrame(first[0]) === null) {
    columns = first.map((h) => HEADER_ALIASES[h.toLowerCase()] || HEADER_ALIASES[h] || null);
    if (!columns.includes('frame')) throw codedError('INVALID_CSV', 'CSV 表头缺少 frame/帧 列');
    start = 1;
  }
  const nodes = [];
  for (let r = start; r < rows.length; r++) {
    const obj = {};
    rows[r].forEach((cell, ci) => { const col = columns[ci]; if (col) obj[col] = cell; });
    if (obj.frame !== undefined) obj.frame = obj.frame.trim();
    try { nodes.push(normalizeNode(obj, r)); } catch (e) {
      throw codedError('INVALID_CSV', `第 ${r + 1} 行：${e.message}`);
    }
  }
  return nodes;
}

module.exports = {
  FPS,
  FULL_TRACK_NAME,
  PAUSE_TRACK_NAME,
  TIMELINE_TOOL_FORMAT,
  ARKPART_FORMAT,
  ARKPART_SECTIONS,
  PLANNER_EVENT_TYPES,
  DEFAULT_NAMING_CONFIG,
  ADJACENT_PAUSE_ADVICE,
  parseFrame,
  normalizeNode,
  normalizeNodes,
  checkAdjacentPauses,
  loadNamingConfig,
  buildPresetName,
  formatTimestamp,
  toTimelineToolJson,
  fromTimelineToolJson,
  toArkpart,
  fromArkpart,
  toCsv,
  fromCsv,
};
