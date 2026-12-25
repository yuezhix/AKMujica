#!/usr/bin/env node
'use strict';
/**
 * CLI entrypoint for Mujica CC Studio Local External MCP Server (stdio JSON-RPC 2.0).
 *
 * Launch via Electron 35 Node runtime (recommended on Windows/macOS so built-in `node:sqlite`
 * is always available without native compilation):
 *   ELECTRON_RUN_AS_NODE=1 studio/node_modules/electron/dist/electron.exe studio/scripts/mcp-server.cjs
 *
 * Or via Node >= 22.5+:
 *   node studio/scripts/mcp-server.cjs --userdata studio/userdata --playbook cc5_dimmo_920_top
 */

const path = require('node:path');
const { createStudioMcpServer } = require('../src/mcp/studio_mcp_server.cjs');

function parseArgs(argv) {
  const out = { userdataDir: null, dbPath: null, playbookId: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--userdata' && argv[i + 1]) { out.userdataDir = path.resolve(argv[++i]); continue; }
    if (a === '--db' && argv[i + 1]) { out.dbPath = path.resolve(argv[++i]); continue; }
    if (a === '--playbook' && argv[i + 1]) { out.playbookId = argv[++i]; continue; }
    const mU = /^--userdata=(.+)$/.exec(a); if (mU) { out.userdataDir = path.resolve(mU[1]); continue; }
    const mD = /^--db=(.+)$/.exec(a); if (mD) { out.dbPath = path.resolve(mD[1]); continue; }
    const mP = /^--playbook=(.+)$/.exec(a); if (mP) { out.playbookId = mP[1]; continue; }
  }
  return out;
}

const opts = parseArgs(process.argv.slice(2));
const server = createStudioMcpServer(opts);
process.stderr.write(`[mujica-cc-studio-mcp] ready (v${server.SERVER_VERSION}, ${server.TOOLS.length} tools)\n`);

const rl = server.serveStdio(process.stdin, process.stdout);
rl.on('close', () => {
  server.close();
  process.exit(0);
});
process.on('SIGINT', () => { server.close(); process.exit(0); });
process.on('SIGTERM', () => { server.close(); process.exit(0); });
