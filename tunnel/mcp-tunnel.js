'use strict';

// mcp-tunnel: 在中继机上运行 Cloudflare 命名隧道，经 Tailscale 内网转发至远端 MCP 主机
// 用法: node mcp-tunnel.js start | restart | stop | status | autostart [on|off|status]
// 特性:
//   - 动态读取 cloudflared/config.yml 的公网域名与 Tailscale 上游地址（零硬编码）
//   - 通过 DoH + Cloudflare 官方 Anycast 真实 IP 传入 --edge，彻底免疫透明代理 Fake-IP 过夜失效
//   - 基于 127.0.0.1:20241/ready 做 30s 实时健康检查 + 计划任务保活，休眠唤醒断链自动恢复
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const ROOT = __dirname;
const CLOUDFLARED_EXE = path.join(ROOT, 'bin', 'cloudflared.exe');
const CF_CONFIG_FILE = path.join(ROOT, 'cloudflared', 'config.yml');
const CF_CERT_FILE = path.join(ROOT, 'cloudflared', 'cert.pem');
const RUNTIME_DIR = path.join(ROOT, 'runtime');
const LOGS_DIR = path.join(RUNTIME_DIR, 'logs');
const PIDS_FILE = path.join(RUNTIME_DIR, 'pids.json');
const STATE_FILE = path.join(RUNTIME_DIR, 'state.json');
const TUNNEL_LOG = path.join(LOGS_DIR, 'tunnel.log');
const RUN_LOG = path.join(LOGS_DIR, 'run.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const METRICS_HOST = '127.0.0.1';
const METRICS_PORT = Number(process.env.TUNNEL_METRICS_PORT || 20241);
const DOH_HOST = (process.env.TUNNEL_DOH_HOST || 'dns.alidns.com').trim();
const HEALTH_CHECK_INTERVAL_MS = 30000;
const HEALTH_FAIL_THRESHOLD = 2; // 连续 2 次 (60s) /ready 异常则重启 cloudflared

// Cloudflare 官方静态 Anycast Argo Tunnel 边缘 IP（DoH 不可用时的兜底）
const FALLBACK_REGION1 = ['198.41.192.27', '198.41.192.47', '198.41.192.67', '198.41.192.107'];
const FALLBACK_REGION2 = ['198.41.200.13', '198.41.200.33', '198.41.200.53', '198.41.200.113'];

const STARTUP_DIR = path.join(
  process.env.APPDATA || '',
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'
);
const STARTUP_VBS = path.join(STARTUP_DIR, 'mcp-tunnel.vbs');

function ensureDirs() {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function parseTunnelRoute() {
  let hostname = (process.env.TUNNEL_PUBLIC_HOSTNAME || '').trim();
  let upstream = (process.env.TUNNEL_UPSTREAM_URL || '').trim();
  try {
    const raw = fs.readFileSync(CF_CONFIG_FILE, 'utf8');
    if (!hostname) {
      const m = raw.match(/^\s*-\s*hostname:\s*["']?([^\s"'#]+)["']?/m);
      if (m) hostname = m[1].trim();
    }
    if (!upstream) {
      const m = raw.match(/^\s*service:\s*["']?(https?:\/\/[^\s"'#]+)["']?/m);
      if (m) upstream = m[1].trim();
    }
  } catch {}
  return {
    hostname: hostname || 'mcp.example.com',
    endpoint: `https://${hostname || 'mcp.example.com'}/mcp`,
    upstream: upstream || 'https://your-host.your-tailnet.ts.net'
  };
}

function pidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killTree(pid) {
  if (!pid) return;
  try { execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' }); } catch {}
}

function runningState() {
  const st = readJson(STATE_FILE, null);
  return st && st.pid && pidAlive(st.pid) ? st : null;
}

function killOrphanTunnels() {
  try {
    const escaped = CF_CONFIG_FILE.replace(/'/g, "''");
    const cmd = `Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" | Where-Object { $_.CommandLine -like '*${escaped}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    execSync(`powershell -NoProfile -Command "${cmd.replace(/"/g, '\\"')}"`, { stdio: 'ignore' });
  } catch {}
}

function stopAll() {
  const pids = readJson(PIDS_FILE, {}) || {};
  const seen = new Set();
  for (const k of ['tunnel', 'supervisor', ...Object.keys(pids)]) {
    const pid = pids[k];
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    killTree(pid);
  }
  killOrphanTunnels();
  try { fs.unlinkSync(PIDS_FILE); } catch {}
  try { fs.unlinkSync(STATE_FILE); } catch {}
}

function rotateIfNeeded(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size >= MAX_LOG_BYTES) {
      const old = filePath + '.old';
      try { fs.unlinkSync(old); } catch {}
      fs.renameSync(filePath, old);
    }
  } catch {}
}

function openRotatedLog(filePath) {
  ensureDirs();
  rotateIfNeeded(filePath);
  return fs.openSync(filePath, 'a');
}

function checkReady(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: METRICS_HOST, port: METRICS_PORT, path: '/ready', method: 'GET', timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function resolveDoH(hostname, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: DOH_HOST,
        port: 443,
        path: `/resolve?name=${hostname}&type=1`,
        method: 'GET',
        family: 4,
        headers: { Accept: 'application/dns-json' },
        timeout: timeoutMs
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const ips = (parsed.Answer || [])
              .filter((a) => a.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(a.data) && !a.data.startsWith('198.18.'))
              .map((a) => a.data);
            resolve(ips);
          } catch {
            resolve([]);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.on('error', () => resolve([]));
    req.end();
  });
}

async function getRealEdgeAddrs() {
  const [r1, r2] = await Promise.all([
    resolveDoH('region1.v2.argotunnel.com'),
    resolveDoH('region2.v2.argotunnel.com')
  ]);
  const list1 = r1.length >= 2 ? r1.slice(0, 4) : FALLBACK_REGION1;
  const list2 = r2.length >= 2 ? r2.slice(0, 4) : FALLBACK_REGION2;
  const unique = [...new Set([...list1, ...list2])];
  return unique.map((ip) => `${ip}:7844`);
}

async function runSupervisor() {
  ensureDirs();
  for (const req of [CLOUDFLARED_EXE, CF_CONFIG_FILE]) {
    if (!fs.existsSync(req)) {
      console.error(`[错误] 缺少文件: ${req}`);
      process.exit(1);
    }
  }

  const route = parseTunnelRoute();
  let shuttingDown = false;
  let tunnelPid = null;
  let spawnEpoch = 0;
  let failStreak = 0;
  let markedReady = false;
  let unhealthyStreak = 0;
  let lastSpawnAt = 0;

  const pids = { supervisor: process.pid };
  const savePids = () => writeJson(PIDS_FILE, pids);
  savePids();

  const markReady = (registered) => {
    if (markedReady) return;
    markedReady = true;
    writeJson(STATE_FILE, {
      endpoint: route.endpoint,
      upstream: route.upstream,
      registered,
      metricsUrl: `http://${METRICS_HOST}:${METRICS_PORT}/ready`,
      pid: process.pid,
      startedAt: new Date().toISOString()
    });
  };

  const shutdown = (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (tunnelPid) killTree(tunnelPid);
    try { fs.unlinkSync(PIDS_FILE); } catch {}
    try { fs.unlinkSync(STATE_FILE); } catch {}
    process.exit(code);
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  async function spawnTunnel() {
    if (shuttingDown) return;
    const myEpoch = ++spawnEpoch;
    lastSpawnAt = Date.now();
    unhealthyStreak = 0;

    const edges = await getRealEdgeAddrs();
    if (shuttingDown || myEpoch !== spawnEpoch) return;

    const env = {
      ...process.env,
      TUNNEL_ORIGIN_CERT: CF_CERT_FILE,
      NO_PROXY: '.ts.net,*.ts.net,100.64.0.0/10,localhost,127.0.0.1',
      no_proxy: '.ts.net,*.ts.net,100.64.0.0/10,localhost,127.0.0.1'
    };

    const args = [
      'tunnel',
      '--config', CF_CONFIG_FILE,
      '--metrics', `${METRICS_HOST}:${METRICS_PORT}`,
      '--no-autoupdate',
      ...edges.flatMap((e) => ['--edge', e]),
      'run'
    ];

    console.log(`[启动] cloudflared (edges=${edges.length}: ${edges.slice(0, 4).join(', ')} ...)`);
    const tn = spawn(CLOUDFLARED_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
    tunnelPid = tn.pid;
    pids.tunnel = tn.pid;
    savePids();

    let logFd = openRotatedLog(TUNNEL_LOG);
    let written = 0;
    try { written = fs.fstatSync(logFd).size; } catch {}

    const onData = (chunk) => {
      try {
        if (written + chunk.length >= MAX_LOG_BYTES) {
          try { fs.closeSync(logFd); } catch {}
          logFd = openRotatedLog(TUNNEL_LOG);
          written = 0;
        }
        fs.writeSync(logFd, chunk);
        written += chunk.length;
      } catch {}
      if (!markedReady && chunk.toString('utf8').includes('Registered tunnel connection')) {
        console.log(`[就绪] Cloudflare 边缘隧道已注册 (${new Date().toISOString()})`);
        markReady(true);
      }
    };

    tn.stdout.on('data', onData);
    tn.stderr.on('data', onData);
    tn.on('exit', (code) => {
      try { fs.closeSync(logFd); } catch {}
      if (tunnelPid === tn.pid) tunnelPid = null;
      if (shuttingDown || myEpoch !== spawnEpoch) return;
      if (Date.now() - lastSpawnAt > 60000) failStreak = 0;
      failStreak += 1;
      const delay = Math.min(10 * failStreak, 60);
      console.log(`[自愈] cloudflared 退出 (code ${code})，${delay}s 后重连...`);
      setTimeout(() => { void spawnTunnel(); }, delay * 1000);
    });
  }

  // 每 30s 检查一次 /ready，防止休眠唤醒或代理刷新后 cloudflared 陷入僵尸重连循环
  let healthChecking = false;
  setInterval(async () => {
    if (shuttingDown || !tunnelPid || healthChecking) return;
    if (Date.now() - lastSpawnAt < 45000) return; // 给刚启动的实例 45s 建连宽限期
    healthChecking = true;
    try {
      const ok = await checkReady(3000);
      if (ok) {
        unhealthyStreak = 0;
        return;
      }
      unhealthyStreak += 1;
      console.log(`[健康检查] /ready 非 200 (${unhealthyStreak}/${HEALTH_FAIL_THRESHOLD})`);
      if (unhealthyStreak >= HEALTH_FAIL_THRESHOLD) {
        console.log(`[自愈] /ready 连续异常，强制重启 cloudflared (pid=${tunnelPid}) ...`);
        spawnEpoch += 1; // 阻止旧实例 exit 回调重复拉起第二个 cloudflared
        const oldPid = tunnelPid;
        tunnelPid = null;
        killTree(oldPid);
        setTimeout(() => { void spawnTunnel(); }, 2000);
      }
    } finally {
      healthChecking = false;
    }
  }, HEALTH_CHECK_INTERVAL_MS).unref();

  console.log(`[启动] Cloudflare 命名隧道 (${route.hostname} -> ${route.upstream}) ...`);
  await spawnTunnel();
  setTimeout(() => {
    if (!markedReady) {
      console.log('[提示] 等待隧道注册超过 20s，后台继续重连（详见 runtime\\logs\\tunnel.log）');
      markReady(false);
    }
  }, 20000).unref();
}

function handleAutostart(sub) {
  const action = sub || 'status';
  if (action === 'status') {
    console.log(`AUTOSTART=${fs.existsSync(STARTUP_VBS) ? 'enabled' : 'disabled'}`);
    console.log(`PATH=${STARTUP_VBS}`);
    process.exit(0);
  }
  if (action === 'on') {
    fs.mkdirSync(STARTUP_DIR, { recursive: true });
    const vbs = [
      "' mcp-tunnel autostart: launch hidden at logon",
      'Set ws = CreateObject("WScript.Shell")',
      `ws.CurrentDirectory = "${ROOT}"`,
      `ws.Run """${process.execPath}"" ""${__filename}"" start", 0, False`,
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
  console.error('用法: node mcp-tunnel.js autostart [on|off|status]');
  process.exit(1);
}

async function main() {
  const [, , cmd, ...rest] = process.argv;

  if (cmd === '_run') {
    await runSupervisor();
    return;
  }

  if (cmd === 'status') {
    const st = runningState();
    if (!st) {
      console.log('STATUS=stopped');
      console.log('READY=false');
      process.exit(0);
    }
    const ready = await checkReady(3000);
    console.log('STATUS=running');
    console.log(`READY=${ready}`);
    console.log(`ENDPOINT=${st.endpoint}`);
    console.log(`UPSTREAM=${st.upstream}`);
    console.log(`STARTED_AT=${st.startedAt}`);
    process.exit(0);
  }

  if (cmd === 'stop') {
    stopAll();
    console.log('STATUS=stopped');
    process.exit(0);
  }

  if (cmd === 'autostart') {
    handleAutostart(rest[0]);
    return;
  }

  if (cmd === 'start' || cmd === 'restart') {
    const cur = runningState();
    if (cmd === 'start' && cur) {
      const ready = await checkReady(3000);
      if (ready) {
        console.log('STATUS=already-running');
        console.log('READY=true');
        console.log(`ENDPOINT=${cur.endpoint}`);
        console.log(`UPSTREAM=${cur.upstream}`);
        process.exit(0);
      }
      // 进程活着但 /ready 不通（如休眠唤醒或假死），自动重启恢复
    }
    if (cur || fs.existsSync(PIDS_FILE)) stopAll();

    ensureDirs();
    const outFd = fs.openSync(RUN_LOG, 'w');
    const child = spawn(process.execPath, [__filename, '_run'], {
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
        console.log(`ENDPOINT=${st.endpoint}`);
        console.log(`UPSTREAM=${st.upstream}`);
        console.log(`REGISTERED=${st.registered}`);
        process.exit(0);
      }
      if (!pidAlive(child.pid)) {
        console.error('STATUS=error');
        console.error('ERR=启动进程已退出，详见 runtime\\logs\\run.log');
        process.exit(1);
      }
      if (Date.now() - t0 > 35000) {
        console.error('STATUS=timeout');
        console.error('ERR=等待超时，详见 runtime\\logs\\run.log 与 runtime\\logs\\tunnel.log');
        process.exit(1);
      }
      setTimeout(poll, 500);
    })();
    return;
  }

  console.log('用法: node mcp-tunnel.js start | restart | stop | status | autostart [on|off|status]');
  process.exit(cmd ? 1 : 0);
}

main().catch((err) => {
  console.error(`STATUS=error\nERR=${err.message}`);
  process.exit(1);
});
