'use strict';

// mcp-share 守护进程：托管 supergateway + OAuth 适配层 + 可选 Cloudflare 命名隧道
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const {
  ROOT,
  LOGS_DIR,
  STATE_FILE,
  PIDS_FILE,
  OAUTH_FILE,
  CLOUDFLARED_EXE,
  CF_CONFIG_FILE,
  CF_CERT_FILE,
  ensureDirs,
  loadConfig,
  writeJson,
  killTree,
  openRotatedLog
} = require('./paths');

const READ_TOOLS = [
  'read_file', 'read_text_file', 'read_media_file', 'read_multiple_files',
  'list_directory', 'list_directory_with_sizes', 'directory_tree',
  'search_files', 'get_file_info', 'list_allowed_directories'
];

const cfg = loadConfig();
const dir = path.resolve(ROOT, cfg.directory);
const port = Number(cfg.port || 8000);
const token = String(cfg.token || '');
const readonly = cfg.readonly === true;
const serverKind = cfg.server || 'filesystem';
const tunnelKind = cfg.tunnel || 'none';
const oauthEnabled = cfg.oauth !== false;
const oauthPort = Number(cfg.oauthPort || 8100);
const sessionTimeoutMs = Math.max(30000, Number(cfg.sessionTimeoutMs || 300000));
const logLevel = ['none', 'info', 'debug'].includes(cfg.logLevel) ? cfg.logLevel : 'none';
const maxLogBytes = Math.max(512 * 1024, Number(cfg.maxLogBytes || 5 * 1024 * 1024));

if (!['named', 'none'].includes(tunnelKind)) {
  console.error('[错误] config.json 的 tunnel 只支持 named / none');
  process.exit(1);
}
if (!token || token.startsWith('REPLACE_WITH_')) {
  console.error('[错误] config.json 中 token 为空或仍是模板占位符，请先运行 npm run token 生成随机令牌');
  process.exit(1);
}

fs.mkdirSync(dir, { recursive: true });
ensureDirs();

const npmRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
const sgEntry = path.join(npmRoot, 'supergateway', 'dist', 'index.js');
const srvEntry = serverKind === 'desktop-commander'
  ? path.join(npmRoot, '@wonderwhy-er', 'desktop-commander', 'dist', 'index.js')
  : path.join(npmRoot, '@modelcontextprotocol', 'server-filesystem', 'dist', 'index.js');

for (const f of [sgEntry, srvEntry]) {
  if (!fs.existsSync(f)) {
    console.error(`[错误] 找不到 ${f}`);
    console.error('请先运行: npm install -g supergateway @modelcontextprotocol/server-filesystem @wonderwhy-er/desktop-commander');
    process.exit(1);
  }
}

const stdioCmd = serverKind === 'desktop-commander'
  ? `"${process.execPath}" "${srvEntry}"`
  : `"${process.execPath}" "${srvEntry}" "${dir}"`;

const sgArgs = [
  sgEntry,
  '--stdio', stdioCmd,
  '--outputTransport', 'streamableHttp',
  '--stateful',
  '--sessionTimeout', String(sessionTimeoutMs),
  '--exitWithProcess', String(process.pid),
  '--host', '127.0.0.1',
  '--port', String(port),
  '--logLevel', logLevel
];

if (readonly && serverKind === 'filesystem') {
  for (const t of READ_TOOLS) sgArgs.push('--tools', t);
} else if (readonly && serverKind === 'desktop-commander') {
  console.warn('[警告] desktop-commander 模式下 readonly=true 不生效，仍具备完整命令/全盘访问权限');
}

const childPids = new Set();
const pids = { supervisor: process.pid };
const restartLog = {};
let shuttingDown = false;
let tunnelFailStreak = 0;

function savePids() {
  try { writeJson(PIDS_FILE, pids); } catch {}
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const pid of childPids) killTree(pid);
  try { fs.unlinkSync(PIDS_FILE); } catch {}
  try { fs.unlinkSync(STATE_FILE); } catch {}
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

function allowRestart(name) {
  const now = Date.now();
  const arr = restartLog[name] || (restartLog[name] = []);
  while (arr.length && now - arr[0] > 600000) arr.shift();
  if (arr.length >= 5) return false;
  arr.push(now);
  return true;
}

function waitPort(targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    (function tryOnce() {
      const s = net.connect(targetPort, '127.0.0.1');
      s.once('connect', () => { s.end(); resolve(); });
      s.once('error', () => {
        s.destroy();
        if (Date.now() - t0 > timeoutMs) reject(new Error(`等待端口 ${targetPort} 超时`));
        else setTimeout(tryOnce, 300);
      });
    })();
  });
}

function startGateway() {
  const logFd = openRotatedLog(path.join(LOGS_DIR, 'supergateway.log'), maxLogBytes);
  const gw = spawn(process.execPath, sgArgs, {
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    env: {
      ...process.env,
      SUPERGATEWAY_API_KEY: token,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8'
    }
  });
  try { fs.closeSync(logFd); } catch {}
  childPids.add(gw.pid);
  pids.gateway = gw.pid;
  savePids();

  gw.on('exit', (code) => {
    childPids.delete(gw.pid);
    if (shuttingDown) return;
    if (allowRestart('gateway')) {
      console.log(`[自愈] 网关退出 (code ${code})，3 秒后原地重启...`);
      setTimeout(startGateway, 3000);
    } else {
      console.error('[错误] 网关 10 分钟内崩溃超过 5 次，放弃');
      shutdown(1);
    }
  });
}

function startOauth() {
  const logFd = openRotatedLog(path.join(LOGS_DIR, 'oauth.log'), maxLogBytes);
  const oa = spawn(process.execPath, [OAUTH_FILE], {
    stdio: ['ignore', logFd, logFd],
    windowsHide: true
  });
  try { fs.closeSync(logFd); } catch {}
  childPids.add(oa.pid);
  pids.oauth = oa.pid;
  savePids();

  oa.on('exit', (code) => {
    childPids.delete(oa.pid);
    if (shuttingDown) return;
    if (allowRestart('oauth')) {
      console.log(`[自愈] OAuth 进程退出 (code ${code})，3 秒后原地重启...`);
      setTimeout(startOauth, 3000);
    } else {
      console.error('[错误] OAuth 10 分钟内崩溃超过 5 次，放弃');
      shutdown(1);
    }
  });
}

function startTunnel(onRegistered) {
  const startedAt = Date.now();
  const tunnelArgs = ['tunnel', '--config', CF_CONFIG_FILE, '--no-autoupdate', 'run'];
  const tn = spawn(CLOUDFLARED_EXE, tunnelArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, TUNNEL_ORIGIN_CERT: CF_CERT_FILE }
  });
  childPids.add(tn.pid);
  pids.tunnel = tn.pid;
  savePids();

  const tunnelLogPath = path.join(LOGS_DIR, 'tunnel.log');
  let logFd = openRotatedLog(tunnelLogPath, maxLogBytes);
  let writtenBytes = 0;
  try { writtenBytes = fs.fstatSync(logFd).size; } catch {}
  let notified = false;

  const onData = (chunk) => {
    try {
      if (writtenBytes + chunk.length >= maxLogBytes) {
        try { fs.closeSync(logFd); } catch {}
        logFd = openRotatedLog(tunnelLogPath, maxLogBytes);
        writtenBytes = 0;
      }
      fs.writeSync(logFd, chunk);
      writtenBytes += chunk.length;
    } catch {}
    if (!notified && typeof onRegistered === 'function' && chunk.toString('utf8').includes('Registered tunnel connection')) {
      notified = true;
      onRegistered();
    }
  };

  tn.stdout.on('data', onData);
  tn.stderr.on('data', onData);
  tn.on('exit', (code) => {
    try { fs.closeSync(logFd); } catch {}
    childPids.delete(tn.pid);
    if (shuttingDown) return;
    if (Date.now() - startedAt > 60000) tunnelFailStreak = 0;
    tunnelFailStreak += 1;
    const delay = Math.min(15 * tunnelFailStreak, 120);
    console.log(`[等待] 隧道退出 (code ${code})，${delay} 秒后重连...`);
    setTimeout(() => startTunnel(null), delay * 1000);
  });
}

function recordReady(endpoint) {
  writeJson(STATE_FILE, {
    endpoint,
    dir,
    readonly,
    server: serverKind,
    tunnel: tunnelKind,
    port,
    oauthPort: oauthEnabled ? oauthPort : null,
    sessionTimeoutMs,
    logLevel,
    pid: process.pid,
    startedAt: new Date().toISOString()
  });

  const mode = serverKind === 'desktop-commander' ? '完全访问(命令+全盘文件)' : (readonly ? '只读' : '读写');
  const shownToken = process.stdout.isTTY ? token : '<见 config.json，日志已脱敏>';
  console.log('');
  console.log('==================================================');
  console.log(' MCP 服务已就绪');
  console.log(` 共享目录 : ${dir} (${mode})`);
  console.log(` 服务端点 : ${endpoint}`);
  console.log(` 访问令牌 : ${shownToken}`);
  console.log(` 会话回收 : ${Math.round(sessionTimeoutMs / 1000)}s | 日志级别: ${logLevel}`);
  console.log('==================================================');
}

async function main() {
  console.log(`[启动] MCP 网关 (supergateway + ${serverKind}, 127.0.0.1:${port}, sessionTimeout=${sessionTimeoutMs}ms, logLevel=${logLevel}) ...`);
  startGateway();
  await waitPort(port, 15000);

  let localPort = port;
  if (oauthEnabled) {
    console.log(`[启动] OAuth 适配层 (127.0.0.1:${oauthPort}) ...`);
    startOauth();
    await waitPort(oauthPort, 10000);
    localPort = oauthPort;
  }

  if (tunnelKind === 'none') {
    savePids();
    recordReady(`http://127.0.0.1:${localPort}/mcp`);
    return;
  }

  for (const required of [CLOUDFLARED_EXE, CF_CONFIG_FILE]) {
    if (!fs.existsSync(required)) {
      console.error(`[错误] 缺少隧道必需文件: ${required}`);
      shutdown(1);
    }
  }

  console.log('[启动] 公网隧道 (Cloudflare named) ...');
  const registered = await new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 20000);
    startTunnel(() => finish(true));
  });

  if (!registered) {
    console.log('[提示] 公网隧道仍在后台建立连接（见 runtime\\logs\\tunnel.log），本地与 Tailnet 入口已就绪');
  }
  recordReady(`https://${cfg.namedHostname}/mcp`);
}

main().catch((err) => {
  console.error(`[错误] ${err.message}`);
  shutdown(1);
});
