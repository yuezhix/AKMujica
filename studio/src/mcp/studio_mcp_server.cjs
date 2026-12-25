'use strict';
/**
 * Mujica CC Studio — Local External MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Mirrors the lightweight zero-extra-dependency stdio design of `serving/mcp_server.py`.
 * Exposes `TacticalSandboxBridge` (6 core tools + full-catalog bilingual primitives
 * retrieval + First-Clear Stability / Frame-Slack / Squad-Coverage scorer + candidate
 * proposal ranker) to external AI clients (Claude Desktop, Cursor, Antigravity, etc.).
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout; all logs go to stderr.
 * Privacy: every payload passes `io.akpack.findPrivacyViolations` so account UIDs or
 * private bilibili URLs can never leak out to AI clients.
 */

const path = require('node:path');
const readline = require('node:readline');

const { openClientDb } = require('../db/client_db');
const sim = require('../sim');
const roster = require('../roster');
const io = require('../io');

const SERVER_NAME = 'mujica-cc-studio';
const SERVER_VERSION = '1.0.3';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const READ_ONLY_HINT = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const WRITE_HINT = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const TOOLS = Object.freeze([
  {
    name: 'studio_get_battlefield_snapshot',
    title: '获取战场快照',
    description: '返回当前危机合约关卡词条、费用配置、关键精英/领袖敌人属性免疫与压控窗口的精简 JSON 快照（<6KB）。',
    inputSchema: {
      type: 'object',
      properties: {
        windowFrames: { description: '可选帧区间 [startFrame, endFrame] 或最大帧数' },
        minEnemyLevel: { type: 'string', enum: ['NORMAL', 'ELITE', 'BOSS'], default: 'ELITE' },
        compact: { type: 'boolean', default: true },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_inspect_wave_or_route',
    title: '侦察波次或敌方路线',
    description: '按敌方实例 ID、波次 ID 或 enemyId 查出精确路径检查点、30FPS 到达帧 ETA 与免疫项。',
    inputSchema: {
      type: 'object',
      properties: {
        targetId: { type: 'string', description: '敌方实例 ID、waveId 或 enemyId' },
      },
      required: ['targetId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_query_counter_operators',
    title: '全图鉴对策与冷门奇兵检索',
    description: '跨全图鉴 473 名干员与 userdata 热更干员的中文仿真原语进行多维对策检索（支持中文缺口标签、敌方免疫排除、合约禁令、协同推荐、常规主流/冷门奇兵分组及 50 号公会池拥有情况）。',
    inputSchema: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' }, description: '缺口标签（如 ["破甲","永控","跨免疫元素","反隐","技力拐","免死","推拉"]）' },
        excludeImmunities: { type: 'array', items: { type: 'string' }, description: '敌方免疫列表（如 ["sleep","stun","teleport"]）' },
        bannedProfessions: { type: 'array', items: { type: 'string' }, description: '禁选职业（如 ["CASTER","SNIPER"]）' },
        bannedPositions: { type: 'array', items: { type: 'string' }, description: '禁选部署位（"MELEE" 或 "RANGED"）' },
        maxCost: { type: 'number', description: '费用上限过滤' },
        excludeRngRisk: { type: 'boolean', default: false, description: '是否排除带随机风险的候选' },
        useGuildAccountPool: { type: 'boolean', default: true, description: '是否联动公会账号池统计拥有数量' },
        limit: { type: 'integer', minimum: 1, maximum: 60, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_get_operator_primitives',
    title: '查看干员中文仿真原语',
    description: '按 charId、中文名或外号查看指定干员的中文仿真效果原语（含官表 blackboard 溯源键、来源置信度与随机风险标签）。',
    inputSchema: {
      type: 'object',
      properties: {
        charId: { type: 'string', description: '干员 charId、中文名或外号（如 char_1042_phatm2 / 酒神 / 琴柳）' },
        skillIndex: { type: 'integer', minimum: 1, maximum: 3, description: '可选技能槽位 1/2/3' },
      },
      required: ['charId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_get_current_playbook',
    title: '读取当前作业轴状态',
    description: '返回工作台当前加载的剧本、干员站位、动作节点、仿真结果与验真 token；可选切换加载指定 playbookId。',
    inputSchema: {
      type: 'object',
      properties: {
        playbookId: { type: 'string', description: '可选：切换加载 userdata/playbooks/<id>.json' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_simulate_playbook_patch',
    title: '沙盒补丁 30FPS 极速验真',
    description: '对当前剧本应用 JSON Patch / 高层战术操作（addAction/updateAction/removeAction/setBuild/addOperator/removeOperator/setStage）并在 30FPS 引擎中实算验真，返回失败帧快照或通过后的验真 token。',
    inputSchema: {
      type: 'object',
      properties: {
        patchOps: { type: 'array', items: { type: 'object' }, description: '补丁操作数组' },
        accountId: { type: 'string', description: '可选：用指定公会账号练度验真' },
        evaluateStability: { type: 'boolean', default: false, description: '通过时是否顺带返回首杀成轴率摘要' },
      },
      required: ['patchOps'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_evaluate_stability',
    title: '评估首杀成轴率与容错裕度',
    description: '对当前轴或指定 token/patchOps 执行帧容错扰动扫描（标出 1 帧死窗与 <5帧过密停帧）、随机风险惩罚、费用冗余与 50 号公会并发开凹面积评分。',
    inputSchema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: '可选：已验真方案的 token' },
        patchOps: { type: 'array', items: { type: 'object' }, description: '可选：临时补丁' },
        includeSquadCoverage: { type: 'boolean', default: true, description: '是否联动 50 号公会池评估并发开凹面积' },
        maxProbedActions: { type: 'integer', minimum: 1, maximum: 24, default: 12 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_rank_proposals',
    title: '按首杀成轴率排序候选方案',
    description: '批量对比多个验真草案（token / patchOps / 已提交待审方案），按综合首杀成轴率与团队并发开凹面积降序排序输出 Top 候选解。',
    inputSchema: {
      type: 'object',
      properties: {
        candidates: {
          type: 'array',
          items: { type: 'object' },
          description: '候选列表 [{ id, label, token | patchOps, rationale }]；省略时对当前已提交待审队列排序',
        },
        includeSquadCoverage: { type: 'boolean', default: true },
        maxProbedActions: { type: 'integer', minimum: 1, maximum: 16, default: 8 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY_HINT,
  },
  {
    name: 'studio_submit_verified_proposal',
    title: '提交验真方案至工作台待审队列',
    description: '仅接受已经通过 30FPS 沙盒验真的方案（按 token 或 patchOps），自动附带首杀成轴率评分并写入 userdata/proposals.json 供组员审阅与一键采纳。',
    inputSchema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: '由 studio_simulate_playbook_patch 返回的验真 token' },
        patchOps: { type: 'array', items: { type: 'object' } },
        accountId: { type: 'string' },
        rationale: { type: 'string', description: '必填：战术思路、容错亮点与推荐理由' },
      },
      required: ['rationale'],
      additionalProperties: false,
    },
    annotations: WRITE_HINT,
  },
]);

const RESOURCES = Object.freeze([
  {
    uri: 'studio://playbook/current',
    name: 'current-playbook',
    title: '当前作业轴状态',
    description: '工作台当前加载的剧本与仿真摘要。',
    mimeType: 'application/json',
  },
  {
    uri: 'studio://primitives/catalog',
    name: 'primitive-catalog',
    title: '16 类中文仿真原语字典',
    description: '全部 16 类标准原语码、中文名、缺口标签与字段规范。',
    mimeType: 'application/json',
  },
  {
    uri: 'studio://proposals/pending',
    name: 'pending-proposals',
    title: '待审验真方案队列',
    description: '已通过 30FPS 引擎验真、写入 userdata/proposals.json 等待组员审阅的方案列表。',
    mimeType: 'application/json',
  },
]);

const RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: 'studio://operator/{charId}/primitives',
    name: 'operator-primitives',
    description: '指定干员的中文仿真原语与官表黑板溯源。',
    mimeType: 'application/json',
  },
]);

function assertPrivacyClean(payload) {
  const hits = io.findPrivacyViolations(payload);
  if (hits.length > 0) {
    const err = new Error(`privacy guard blocked response (${hits[0].reason})`);
    err.code = 'PRIVACY_VIOLATION';
    throw err;
  }
}

function createStudioMcpServer(options = {}) {
  const userdataDir = path.resolve(
    options.userdataDir
      || process.env.MUJICA_USERDATA_DIR
      || path.join(__dirname, '..', '..', 'userdata')
  );
  const store = io.createUserdataStore(userdataDir);
  const clientDb = options.clientDb || openClientDb({ dbPath: options.dbPath, userdataDir });
  const ownsDb = !options.clientDb;

  function loadCustomOps() { return store.readJson('custom_operators.json', {}) || {}; }
  function loadCustomEnemies() { return store.readJson('custom_enemies.json', {}) || {}; }
  function loadCustomPrimitives() { return store.readJson('custom_primitives.json', {}) || {}; }
  function loadAccounts() {
    const raw = store.readAccounts({ accounts: [] });
    return Array.isArray(raw && raw.accounts) ? raw.accounts : (Array.isArray(raw) ? raw : []);
  }
  function loadProposals() {
    const raw = store.readJson('proposals.json', []);
    return Array.isArray(raw) ? raw : [];
  }
  function saveProposals(list) {
    store.writeJson('proposals.json', list);
  }

  function getMergedPrimitives(charId) {
    const dbList = clientDb.getOperatorPrimitives(charId);
    const ovMap = loadCustomPrimitives();
    return io.mergeOperatorPrimitives(dbList, ovMap[charId]);
  }

  function getOverlayOpts() {
    const customOps = loadCustomOps();
    const customEnemies = loadCustomEnemies();
    const customPrims = loadCustomPrimitives();
    const opts = {};
    if (Object.keys(customOps).length > 0) {
      opts.resolveOperatorStats = (charId, build) => io.resolveOperatorStatsWithOverlay(
        charId, build, clientDb, customOps, (id) => sim.presets.getPreset(id)
      );
    }
    if (Object.keys(customEnemies).length > 0) {
      opts.getEnemy = (enemyId) => io.resolveEnemyWithOverlay(enemyId, clientDb, customEnemies);
    }
    if (Object.keys(customPrims).length > 0) {
      opts.getOperatorPrimitives = getMergedPrimitives;
    }
    return opts;
  }

  function loadInitialPlaybook(pbId) {
    if (pbId) {
      const loaded = store.readPlaybook(pbId, null);
      if (loaded) return loaded;
    }
    const list = store.listPlaybooks();
    if (list.includes('cc5_dimmo_920_top')) {
      const p = store.readPlaybook('cc5_dimmo_920_top', null);
      if (p) return p;
    }
    if (list.length) {
      const p = store.readPlaybook(list[0], null);
      if (p) return p;
    }
    return clientDb.buildDefaultDemoPlaybook();
  }

  let activeRawPlaybook = options.playbook || loadInitialPlaybook(options.playbookId);
  let hydratedCacheSrc = null;
  let hydratedCachePb = null;
  const persistedProposals = loadProposals();

  const sandboxCtx = {
    get playbook() {
      if (activeRawPlaybook !== hydratedCacheSrc) {
        hydratedCacheSrc = activeRawPlaybook;
        hydratedCachePb = clientDb.hydratePlaybookForSim(activeRawPlaybook, getOverlayOpts());
      }
      return hydratedCachePb;
    },
    get accountPool() { return { accounts: loadAccounts() }; },
    clientDb,
    rosterModule: roster,
    getCustomOperators: loadCustomOps,
    getCustomPrimitives: loadCustomPrimitives,
    getOperatorPrimitives: getMergedPrimitives,
    simulatePlaybook: (pb, simOpts) => clientDb.simulateWithDb(pb, Object.assign({}, getOverlayOpts(), simOpts || {})),
    proposals: persistedProposals,
    onProposal: (proposal) => {
      // Persist deduplicated by proposalId (most recent first, cap at 50)
      const existing = loadProposals().filter((p) => p && p.proposalId !== proposal.proposalId);
      existing.unshift(proposal);
      saveProposals(existing.slice(0, 50));
    },
  };

  const bridge = sim.createTacticalSandboxBridge(sandboxCtx);
  let initialized = false;
  let protocolVersion = LATEST_PROTOCOL_VERSION;

  function makeResult(id, result) { return { jsonrpc: '2.0', id, result }; }
  function makeError(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    return { jsonrpc: '2.0', id, error: err };
  }

  function callTool(name, args) {
    const a = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'studio_get_battlefield_snapshot':
        return bridge.getBattlefieldSnapshot(a);
      case 'studio_inspect_wave_or_route':
        if (!a.targetId || typeof a.targetId !== 'string') throw Object.assign(new Error('missing required argument: targetId'), { rpcCode: INVALID_PARAMS });
        return bridge.inspectWaveOrRoute(a.targetId);
      case 'studio_query_counter_operators':
        return bridge.queryCounterOperators(a);
      case 'studio_get_operator_primitives':
        if (!a.charId || typeof a.charId !== 'string') throw Object.assign(new Error('missing required argument: charId'), { rpcCode: INVALID_PARAMS });
        return bridge.getOperatorPrimitives(a);
      case 'studio_get_current_playbook':
        if (a.playbookId) {
          const loaded = store.readPlaybook(a.playbookId, null);
          if (!loaded) throw Object.assign(new Error(`playbook not found: ${a.playbookId}`), { rpcCode: INVALID_PARAMS });
          activeRawPlaybook = loaded;
          hydratedCacheSrc = null;
        }
        return Object.assign(bridge.getCurrentPlaybookState(), { availablePlaybooks: store.listPlaybooks() });
      case 'studio_simulate_playbook_patch':
        if (!Array.isArray(a.patchOps)) throw Object.assign(new Error('patchOps must be an array'), { rpcCode: INVALID_PARAMS });
        return bridge.simulatePlaybookPatch(a.patchOps, {
          accountId: a.accountId || undefined,
          evaluateStability: Boolean(a.evaluateStability),
        });
      case 'studio_evaluate_stability':
        return bridge.evaluatePlaybookStability(a);
      case 'studio_rank_proposals':
        return bridge.rankCandidateProposals(a);
      case 'studio_submit_verified_proposal':
        if (!a.rationale || typeof a.rationale !== 'string' || !a.rationale.trim()) {
          throw Object.assign(new Error('missing required argument: rationale'), { rpcCode: INVALID_PARAMS });
        }
        return bridge.submitVerifiedProposal(
          { token: a.token, patchOps: a.patchOps, accountId: a.accountId },
          a.rationale
        );
      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: INVALID_PARAMS });
    }
  }

  function readResource(uri) {
    const u = String(uri || '').trim();
    if (u === 'studio://playbook/current') {
      return bridge.getCurrentPlaybookState();
    }
    if (u === 'studio://primitives/catalog') {
      return { count: sim.primitiveCatalog.CANONICAL_CODES.length, primitives: sim.primitiveCatalog.listPrimitiveSpecs() };
    }
    if (u === 'studio://proposals/pending') {
      const list = loadProposals().map((p) => ({
        proposalId: p.proposalId,
        token: p.token,
        rationale: p.rationale,
        submittedAt: p.submittedAt,
        stability: p.stability || null,
        totalFrames: p.totalFrames,
      }));
      return { count: list.length, proposals: list };
    }
    const opMatch = /^studio:\/\/operator\/([^/]+)\/primitives$/.exec(u);
    if (opMatch) {
      return bridge.getOperatorPrimitives({ charId: decodeURIComponent(opMatch[1]) });
    }
    throw Object.assign(new Error(`Unknown resource URI: ${u}`), { rpcCode: INVALID_PARAMS });
  }

  function handleRequest(req) {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      return makeError(null, INVALID_REQUEST, 'Invalid Request: expected a JSON object');
    }
    const id = req.id;
    const isNotification = !('id' in req);
    const method = req.method;

    if (req.jsonrpc !== '2.0') {
      return isNotification ? null : makeError(id, INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
    }
    if (method == null && ('result' in req || 'error' in req)) {
      return null;
    }
    if (typeof method !== 'string') {
      return isNotification ? null : makeError(id, INVALID_REQUEST, 'Invalid Request: missing method');
    }
    const params = req.params || {};
    if (typeof params !== 'object' || Array.isArray(params)) {
      return isNotification ? null : makeError(id, INVALID_PARAMS, 'params must be an object');
    }

    if (isNotification) {
      if (method === 'notifications/initialized') initialized = true;
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requested = params.protocolVersion;
          protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
          return makeResult(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions: 'Mujica CC Studio 本地危机合约开荒沙盒 MCP 服务：支持全图鉴 473 人中文原语检索、30FPS 补丁验真、首杀成轴率容错评分与待审方案提交。',
          });
        }
        case 'ping':
          return makeResult(id, {});
        case 'tools/list':
          return makeResult(id, { tools: TOOLS });
        case 'tools/call': {
          const toolName = params.name;
          if (!toolName || typeof toolName !== 'string') {
            return makeError(id, INVALID_PARAMS, 'tools/call requires string name');
          }
          const payload = callTool(toolName, params.arguments || {});
          assertPrivacyClean(payload);
          return makeResult(id, {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
            isError: false,
          });
        }
        case 'resources/list':
          return makeResult(id, { resources: RESOURCES });
        case 'resources/templates/list':
          return makeResult(id, { resourceTemplates: RESOURCE_TEMPLATES });
        case 'resources/read': {
          const uri = params.uri;
          if (!uri || typeof uri !== 'string') return makeError(id, INVALID_PARAMS, 'resources/read requires uri');
          const data = readResource(uri);
          assertPrivacyClean(data);
          return makeResult(id, {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
          });
        }
        case 'prompts/list':
          return makeResult(id, { prompts: [] });
        default:
          return makeError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (err) {
      if (err && err.code === 'PRIVACY_VIOLATION') {
        return makeError(id, INTERNAL_ERROR, 'privacy guard blocked response');
      }
      if (err && err.rpcCode) {
        return makeError(id, err.rpcCode, String(err.message || err));
      }
      return makeError(id, INTERNAL_ERROR, String((err && err.message) || err));
    }
  }

  function serveStdio(input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let resp;
      try {
        const msg = JSON.parse(trimmed);
        resp = handleRequest(msg);
      } catch (err) {
        resp = makeError(null, PARSE_ERROR, `Parse error: ${err.message}`);
      }
      if (resp != null) {
        output.write(JSON.stringify(resp) + '\n');
      }
    });
    return rl;
  }

  function close() {
    if (ownsDb && clientDb && typeof clientDb.close === 'function') {
      clientDb.close();
    }
  }

  return {
    SERVER_NAME,
    SERVER_VERSION,
    TOOLS,
    RESOURCES,
    RESOURCE_TEMPLATES,
    get initialized() { return initialized; },
    handleRequest,
    serveStdio,
    close,
  };
}

module.exports = {
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  RESOURCES,
  RESOURCE_TEMPLATES,
  createStudioMcpServer,
};
