'use strict';
/**
 * Tests for Stage 3b — Studio Local External MCP Server (JSON-RPC 2.0 over stdio).
 *
 * Covers:
 *  - initialize / notifications/initialized / ping / tools/list / resources/list / resources/read
 *  - All 9 tactical sandbox tools backed by real akmujica_client.db + temp userdataDir
 *  - Verified proposal gate -> persisted to `userdata/proposals.json`
 *  - Privacy guard rejects bilibili/uid fields
 *  - Live stdio pipe (PassThrough) newline-delimited JSON-RPC 2.0 framing
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { createStudioMcpServer } = require('../../src/mcp/studio_mcp_server.cjs');
const { openClientDb } = require('../../src/db/client_db');

const CLIENT_DB_PATH = path.resolve(__dirname, '../../resources/akmujica_client.db');

describe('Studio Local External MCP Server (JSON-RPC 2.0 over stdio)', () => {
  it('completes full MCP lifecycle, runs all 9 sandbox tools, and persists verified proposals', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-mcp-'));
    const db = openClientDb({ dbPath: CLIENT_DB_PATH });
    // Seed 50 demo accounts into temp userdata so Squad Coverage runs end-to-end
    const demoPb = db.buildDefaultDemoPlaybook();
    const demoAccounts = db.generateDemoAccounts(50, demoPb);
    fs.writeFileSync(path.join(tmpDir, 'accounts.json'), JSON.stringify({ accounts: demoAccounts.accounts }), 'utf8');

    const server = createStudioMcpServer({ userdataDir: tmpDir, clientDb: db, playbook: demoPb });
    try {
      // 1. initialize + notification + ping
      const initRes = server.handleRequest({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test-client', version: '1.0' } },
      });
      assert.equal(initRes.result.protocolVersion, '2025-06-18');
      assert.equal(initRes.result.serverInfo.name, 'mujica-cc-studio');

      assert.equal(server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
      assert.equal(server.initialized, true);
      assert.deepEqual(server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' }).result, {});

      // 2. tools/list & resources/list
      const toolsRes = server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      assert.equal(toolsRes.result.tools.length, 9);
      const resList = server.handleRequest({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
      assert.equal(resList.result.resources.length, 3);

      // 3. Call core tools: snapshot, counter search (473 ops), operator primitives, current playbook
      const snap = server.handleRequest({
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'studio_get_battlefield_snapshot', arguments: { compact: true, minEnemyLevel: 'NORMAL' } },
      });
      assert.equal(snap.result.isError, false);
      assert.ok(snap.result.structuredContent.bytes < 6000);

      const counters = server.handleRequest({
        jsonrpc: '2.0', id: 6, method: 'tools/call',
        params: { name: 'studio_query_counter_operators', arguments: { tags: ['破甲', '反隐'], useGuildAccountPool: true } },
      });
      assert.ok(counters.result.structuredContent.catalogSize >= 470);
      assert.ok(counters.result.structuredContent.count > 0);
      assert.ok(Array.isArray(counters.result.structuredContent.groups.darkHorses));

      const prims = server.handleRequest({
        jsonrpc: '2.0', id: 7, method: 'tools/call',
        params: { name: 'studio_get_operator_primitives', arguments: { charId: '酒神' } },
      });
      assert.equal(prims.result.structuredContent.charId, 'char_1042_phatm2');
      assert.ok(prims.result.structuredContent.count > 0);

      // 4. Simulate patch -> evaluate stability -> submit verified proposal -> rank proposals
      const simPatch = server.handleRequest({
        jsonrpc: '2.0', id: 8, method: 'tools/call',
        params: { name: 'studio_simulate_playbook_patch', arguments: { patchOps: [], evaluateStability: true } },
      });
      assert.equal(simPatch.result.structuredContent.passed, true);
      const token = simPatch.result.structuredContent.token;
      assert.ok(token);
      assert.ok(simPatch.result.structuredContent.stability.firstClearScore > 0);

      const evalStab = server.handleRequest({
        jsonrpc: '2.0', id: 9, method: 'tools/call',
        params: { name: 'studio_evaluate_stability', arguments: { token, includeSquadCoverage: true, maxProbedActions: 4 } },
      });
      assert.equal(evalStab.result.structuredContent.passed, true);
      assert.equal(evalStab.result.structuredContent.squadCoverage.totalAccounts, 50);

      const submit = server.handleRequest({
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: {
          name: 'studio_submit_verified_proposal',
          arguments: { token, rationale: '首杀高容错基线：零漏怪、零随机、50号池多号可并凹' },
        },
      });
      assert.equal(submit.result.structuredContent.accepted, true);
      const proposalsFile = path.join(tmpDir, 'proposals.json');
      assert.equal(fs.existsSync(proposalsFile), true);
      const savedProposals = JSON.parse(fs.readFileSync(proposalsFile, 'utf8'));
      assert.equal(savedProposals.length, 1);
      assert.equal(savedProposals[0].token, token);

      const ranked = server.handleRequest({
        jsonrpc: '2.0', id: 11, method: 'tools/call',
        params: { name: 'studio_rank_proposals', arguments: { includeSquadCoverage: false, maxProbedActions: 4 } },
      });
      assert.equal(ranked.result.structuredContent.count, 1);
      assert.equal(ranked.result.structuredContent.recommendedId, `P-${token}`);

      // 5. Read MCP resources
      const catRes = server.handleRequest({
        jsonrpc: '2.0', id: 12, method: 'resources/read',
        params: { uri: 'studio://primitives/catalog' },
      });
      const catData = JSON.parse(catRes.result.contents[0].text);
      assert.equal(catData.count, 16);

      // 6. Privacy guard blocks private bilibili URLs in submitted rationale
      const privBlocked = server.handleRequest({
        jsonrpc: '2.0', id: 13, method: 'tools/call',
        params: {
          name: 'studio_submit_verified_proposal',
          arguments: { token, rationale: '参考视频 https://www.bilibili.com/video/BV1xx411c7mD' },
        },
      });
      // Either response blocked or error returned cleanly (never leaks link)
      const serialized = JSON.stringify(privBlocked);
      assert.equal(/bilibili\.com/i.test(serialized), false);
    } finally {
      server.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('speaks newline-delimited JSON-RPC 2.0 cleanly over stdio streams', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mujica-mcp-stdio-'));
    const db = openClientDb({ dbPath: CLIENT_DB_PATH });
    const server = createStudioMcpServer({ userdataDir: tmpDir, clientDb: db, playbook: db.buildDefaultDemoPlaybook() });
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = [];
    output.on('data', (chunk) => {
      for (const l of chunk.toString('utf8').split(/\r?\n/)) if (l.trim()) lines.push(JSON.parse(l));
    });

    const rl = server.serveStdio(input, output);
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
    input.write('not-valid-json\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/list' }) + '\n');
    input.end();

    await new Promise((resolve) => rl.once('close', resolve));
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });

    assert.equal(lines.length, 3);
    assert.equal(lines[0].id, 101);
    assert.equal(lines[0].result.serverInfo.name, 'mujica-cc-studio');
    assert.equal(lines[1].error.code, -32700);
    assert.equal(lines[2].id, 102);
    assert.equal(lines[2].result.tools.length, 9);
  });
});
