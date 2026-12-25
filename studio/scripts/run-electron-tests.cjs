'use strict';
/**
 * Runs all studio JS test suites inside Electron 35's bundled Node runtime
 * (`ELECTRON_RUN_AS_NODE=1 electron.exe --test ...`) to verify native
 * `node:sqlite` + ABI compatibility.
 */
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const studioDir = path.resolve(__dirname, '..');

function resolveElectronBinary() {
  // Resolve Electron's executable cleanly from studio/node_modules/electron
  const electronPath = require(require.resolve('electron', { paths: [studioDir] }));
  if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
    throw new Error(`Could not locate electron executable (resolved: ${electronPath})`);
  }
  return electronPath;
}

function discoverTestFiles(rootDir) {
  const testsRoot = path.join(rootDir, 'tests');
  const preferredOrder = ['sim', 'roster', 'runtime', 'integration'];
  const entries = fs.existsSync(testsRoot) ? fs.readdirSync(testsRoot, { withFileTypes: true }) : [];
  const dirs = entries
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => {
      const ia = preferredOrder.indexOf(a);
      const ib = preferredOrder.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      return a.localeCompare(b);
    });

  const files = [];
  for (const dir of dirs) {
    const fullDir = path.join(testsRoot, dir);
    const items = fs.readdirSync(fullDir)
      .filter((f) => f.endsWith('.test.js') || f.endsWith('.test.cjs'))
      .sort();
    for (const item of items) {
      files.push(path.join(fullDir, item));
    }
  }
  return files;
}

function main() {
  const extraArgs = process.argv.slice(2);
  const electronExe = resolveElectronBinary();
  const testFiles = extraArgs.length ? extraArgs : discoverTestFiles(studioDir);
  if (!testFiles.length) {
    console.error('[run-electron-tests] No test files found under studio/tests/*/*.test.js');
    process.exit(1);
  }

  console.log(`[run-electron-tests] Running ${testFiles.length} test files via Electron 35 Node runtime:`);
  console.log(`[run-electron-tests] Executable: ${electronExe}`);

  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
  const runnerArgs = extraArgs.length
    ? ['--test', ...testFiles]
    : ['--test', '--test-concurrency=4', ...testFiles];
  const child = childProcess.spawn(electronExe, runnerArgs, {
    cwd: studioDir,
    env,
    stdio: 'inherit',
    windowsHide: false,
  });

  child.on('error', (err) => {
    console.error('[run-electron-tests] Failed to spawn Electron:', err);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      console.error(`[run-electron-tests] Terminated by signal ${signal}`);
      process.exit(1);
    }
    process.exit(code == null ? 1 : code);
  });
}

if (require.main === module) {
  main();
}

module.exports = { resolveElectronBinary, discoverTestFiles };
