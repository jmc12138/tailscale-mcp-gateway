'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = __dirname;
const BIN_DIR = path.join(ROOT, 'bin');
const CF_DIR = path.join(ROOT, 'cloudflared');
const RUNTIME_DIR = path.join(ROOT, 'runtime');
const LOGS_DIR = path.join(RUNTIME_DIR, 'logs');

const CONFIG_FILE = path.join(ROOT, 'config.json');
const STATE_FILE = path.join(RUNTIME_DIR, 'state.json');
const PIDS_FILE = path.join(RUNTIME_DIR, 'pids.json');
const ENTRY_FILE = path.join(ROOT, 'mcp-share.js');
const SUPERVISOR_FILE = path.join(SRC_DIR, 'supervisor.js');
const OAUTH_FILE = path.join(SRC_DIR, 'oauth.js');
const TEST_FILE = path.join(SRC_DIR, 'test-oauth.js');

const CLOUDFLARED_EXE = path.join(BIN_DIR, 'cloudflared.exe');
const CF_CONFIG_FILE = path.join(CF_DIR, 'config.yml');
const CF_CERT_FILE = path.join(CF_DIR, 'cert.pem');

const STARTUP_DIR = path.join(
  process.env.APPDATA || '',
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'
);
const STARTUP_VBS = path.join(STARTUP_DIR, 'mcp-share.vbs');

function ensureDirs() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function loadConfig() {
  const cfg = readJson(CONFIG_FILE, null);
  if (!cfg) throw new Error(`配置文件不存在或无法解析: ${CONFIG_FILE}`);
  return cfg;
}

function pidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runningState() {
  const st = readJson(STATE_FILE, null);
  return st && st.pid && pidAlive(st.pid) ? st : null;
}

function killTree(pid) {
  if (!pid) return false;
  try {
    execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function stopFromPids(pidsFile = PIDS_FILE, stateFile = STATE_FILE) {
  const pids = readJson(pidsFile, {}) || {};
  const order = ['tunnel', 'oauth', 'gateway', 'supervisor'];
  const seen = new Set();
  const stopped = [];

  for (const name of [...order, ...Object.keys(pids)]) {
    const pid = pids[name];
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const ok = killTree(pid);
    stopped.push({ name, pid, ok });
  }

  try { fs.unlinkSync(pidsFile); } catch {}
  try { fs.unlinkSync(stateFile); } catch {}
  return stopped;
}

function rotateIfNeeded(filePath, maxBytes) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size >= maxBytes) {
      const oldPath = filePath + '.old';
      try { fs.unlinkSync(oldPath); } catch {}
      fs.renameSync(filePath, oldPath);
    }
  } catch {}
}

function openRotatedLog(filePath, maxBytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  rotateIfNeeded(filePath, maxBytes);
  return fs.openSync(filePath, 'a');
}

module.exports = {
  ROOT,
  SRC_DIR,
  BIN_DIR,
  CF_DIR,
  RUNTIME_DIR,
  LOGS_DIR,
  CONFIG_FILE,
  STATE_FILE,
  PIDS_FILE,
  ENTRY_FILE,
  SUPERVISOR_FILE,
  OAUTH_FILE,
  TEST_FILE,
  CLOUDFLARED_EXE,
  CF_CONFIG_FILE,
  CF_CERT_FILE,
  STARTUP_DIR,
  STARTUP_VBS,
  ensureDirs,
  readJson,
  writeJson,
  loadConfig,
  pidAlive,
  runningState,
  killTree,
  stopFromPids,
  rotateIfNeeded,
  openRotatedLog
};
