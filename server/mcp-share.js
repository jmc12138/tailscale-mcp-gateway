'use strict';

// mcp-share 唯一命令行入口
// 用法:
//   node mcp-share.js start   [目录] [--readonly|--rw] [--tunnel named|none] [--port N]
//   node mcp-share.js restart [目录] [--readonly|--rw] [--tunnel named|none] [--port N]
//   node mcp-share.js stop
//   node mcp-share.js status
//   node mcp-share.js test [baseUrl]
//   node mcp-share.js autostart [on|off|status]
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const {
  ROOT,
  LOGS_DIR,
  CONFIG_FILE,
  STATE_FILE,
  PIDS_FILE,
  ENTRY_FILE,
  SUPERVISOR_FILE,
  TEST_FILE,
  STARTUP_DIR,
  STARTUP_VBS,
  ensureDirs,
  readJson,
  writeJson,
  pidAlive,
  runningState,
  stopFromPids
} = require('./src/paths');

function printClient(st, token) {
  const clientCfg = {
    mcpServers: {
      'remote-pc': {
        type: 'http',
        url: st.endpoint,
        headers: { Authorization: `Bearer ${token}` }
      }
    }
  };
  console.log(`ENDPOINT=${st.endpoint}`);
  console.log(`DIR=${st.dir}`);
  console.log(`MODE=${st.readonly ? 'readonly' : 'readwrite'}`);
  console.log(`CLIENT_CONFIG=${JSON.stringify(clientCfg)}`);
}

function printUsage() {
  console.log('用法: node mcp-share.js <command> [options]');
  console.log('  start   [目录] [--readonly|--rw] [--tunnel named|none] [--port N]');
  console.log('  restart [目录] [--readonly|--rw] [--tunnel named|none] [--port N]');
  console.log('  stop');
  console.log('  status');
  console.log('  test    [baseUrl]');
  console.log('  autostart [on|off|status]');
}

function handleAutostart(sub) {
  const action = sub || 'status';
  if (action === 'status') {
    const enabled = fs.existsSync(STARTUP_VBS);
    console.log(`AUTOSTART=${enabled ? 'enabled' : 'disabled'}`);
    console.log(`PATH=${STARTUP_VBS}`);
    process.exit(0);
  }
  if (action === 'on') {
    fs.mkdirSync(STARTUP_DIR, { recursive: true });
    const vbs = [
      "' mcp-share autostart: launch hidden at logon",
      'Set ws = CreateObject("WScript.Shell")',
      `ws.CurrentDirectory = "${ROOT}"`,
      `ws.Run """${process.execPath}"" ""${ENTRY_FILE}"" start", 0, False`,
      ''
    ].join('\r\n');
    fs.writeFileSync(STARTUP_VBS, vbs, 'utf8');
    console.log('AUTOSTART=enabled');
    console.log(`PATH=${STARTUP_VBS}`);
    process.exit(0);
  }
  if (action === 'off') {
    try { fs.unlinkSync(STARTUP_VBS); } catch {}
    console.log('AUTOSTART=disabled');
    console.log(`PATH=${STARTUP_VBS}`);
    process.exit(0);
  }
  console.error('用法: node mcp-share.js autostart [on|off|status]');
  process.exit(1);
}

const [, , cmd, ...rest] = process.argv;

if (cmd === 'status') {
  const st = runningState();
  if (!st) {
    console.log('STATUS=stopped');
    process.exit(0);
  }
  console.log('STATUS=running');
  printClient(st, (readJson(CONFIG_FILE, {}) || {}).token || '');
  process.exit(0);
}

if (cmd === 'stop') {
  if (!fs.existsSync(PIDS_FILE) && !fs.existsSync(STATE_FILE)) {
    console.log('STATUS=stopped');
    process.exit(0);
  }
  stopFromPids();
  console.log('STATUS=stopped');
  process.exit(0);
}

if (cmd === 'test') {
  const res = spawnSync(process.execPath, [TEST_FILE, ...rest], { stdio: 'inherit' });
  process.exit(res.status == null ? 1 : res.status);
}

if (cmd === 'autostart') {
  handleAutostart(rest[0]);
}

if (cmd === 'start' || cmd === 'restart') {
  const cfg = readJson(CONFIG_FILE, null);
  if (!cfg) {
    console.error('STATUS=error');
    console.error('ERR=config.json 不存在，请先复制 config.example.json 为 config.json 并填入 token');
    process.exit(1);
  }

  let dirArg = null;
  let hasOverride = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--readonly') { cfg.readonly = true; hasOverride = true; }
    else if (a === '--rw') { cfg.readonly = false; hasOverride = true; }
    else if (a === '--tunnel') { cfg.tunnel = rest[++i]; hasOverride = true; }
    else if (a === '--port') { cfg.port = Number(rest[++i]); hasOverride = true; }
    else if (!a.startsWith('--')) { dirArg = a; hasOverride = true; }
  }
  if (dirArg) cfg.directory = path.resolve(dirArg);

  const cur = runningState();
  if (cmd === 'start' && cur && !hasOverride) {
    console.log('STATUS=already-running');
    printClient(cur, cfg.token);
    process.exit(0);
  }
  if (cur || fs.existsSync(PIDS_FILE)) {
    stopFromPids();
  }

  writeJson(CONFIG_FILE, cfg);
  ensureDirs();

  const outFd = fs.openSync(path.join(LOGS_DIR, 'run.log'), 'w');
  const child = spawn(process.execPath, [SUPERVISOR_FILE], {
    detached: true,
    stdio: ['ignore', outFd, outFd],
    windowsHide: true
  });
  try { fs.closeSync(outFd); } catch {}
  child.unref();

  const t0 = Date.now();
  (function poll() {
    const st = runningState();
    if (st) {
      console.log('STATUS=started');
      printClient(st, cfg.token);
      process.exit(0);
    }
    if (!pidAlive(child.pid)) {
      console.error('STATUS=error');
      console.error('ERR=启动进程已退出，详见 runtime\\logs\\run.log');
      process.exit(1);
    }
    if (Date.now() - t0 > 200000) {
      console.error('STATUS=timeout');
      console.error('ERR=等待服务就绪超时，详见 runtime\\logs\\run.log 与 runtime\\logs\\tunnel.log');
      process.exit(1);
    }
    setTimeout(poll, 1000);
  })();
} else {
  printUsage();
  process.exit(cmd ? 1 : 0);
}
