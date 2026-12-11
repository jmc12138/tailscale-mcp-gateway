'use strict';

// OAuth 2.1 适配层（RFC 7591 DCR + PKCE S256 + RFC 8414/9728 发现）+ /mcp 流式 gzip 反向代理
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const { loadConfig } = require('./paths');

const cfg = loadConfig();
const MASTER = String(cfg.token || '');
const TARGET_PORT = Number(cfg.port || 8000);
const LISTEN_PORT = Number(cfg.oauthPort || 8100);
const PUBLIC_HOST = String(cfg.namedHostname || '').trim();

if (!MASTER || MASTER.startsWith('REPLACE_WITH_')) {
  console.error('[oauth] config.json 中 token 为空或仍是模板占位符');
  process.exit(1);
}

const MASTER_HASH = crypto.createHash('sha256').update(MASTER, 'utf8').digest();
const MAX_BODY_BYTES = 64 * 1024;
const HARD_DRAIN_CAP = 512 * 1024;
const MAX_CLIENTS = 200;
const MAX_CODES = 200;
const CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 2 * 60 * 1000;
const AUTH_WINDOW_MS = 5 * 60 * 1000;
const AUTH_MAX_FAILURES = 10;
const SSE_IDLE_KA_MS = 20000;

const clients = new Map();
const codes = new Map();
const authFails = new Map();

const upstreamAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 16,
  maxFreeSockets: 4
});

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of codes) if (v.expires < now) codes.delete(k);
  for (const [k, v] of clients) if (now - v.createdAt > CLIENT_TTL_MS) clients.delete(k);
  for (const [k, v] of authFails) if (v.resetAt < now) authFails.delete(k);
}, 60000).unref();

const log = (msg) => console.log(`[oauth] ${new Date().toISOString()} ${msg}`);
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function baseUrl(req) {
  if (PUBLIC_HOST && (req.headers['cf-ray'] || req.headers['cf-connecting-ip'])) {
    return 'https://' + PUBLIC_HOST;
  }
  return 'https://' + (req.headers['x-forwarded-host'] || req.headers.host);
}

function clientIp(req) {
  const fwd = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function tokenMatches(input) {
  const digest = crypto.createHash('sha256').update(String(input || ''), 'utf8').digest();
  return crypto.timingSafeEqual(digest, MASTER_HASH);
}

function isAllowedRedirectUri(uri) {
  if (typeof uri !== 'string' || uri.length > 2048) return false;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    ...extraHeaders
  });
  res.end(JSON.stringify(obj));
}

function sendHtml(res, status, title, inner) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:sans-serif;max-width:26em;margin:4em auto;line-height:1.7;padding:0 1em">
${inner}
</body></html>`);
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let tooLarge = false;
    let settled = false;
    const chunks = [];

    const fail413 = () => {
      if (settled) return;
      settled = true;
      const err = new Error('Payload too large');
      err.statusCode = 413;
      reject(err);
    };

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        if (total > HARD_DRAIN_CAP) {
          req.destroy();
          fail413();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (tooLarge) return fail413();
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function checkRateLimit(ip) {
  const rec = authFails.get(ip);
  return Boolean(rec && rec.resetAt >= Date.now() && rec.count >= AUTH_MAX_FAILURES);
}

function recordAuthFailure(ip) {
  const now = Date.now();
  const rec = authFails.get(ip);
  if (!rec || rec.resetAt < now) {
    authFails.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
  } else {
    rec.count += 1;
  }
}

function proxyToGateway(req, res, pathname) {
  const rawAE = String(req.headers['accept-encoding'] || '');
  const acceptGzip = /\bgzip\b/i.test(rawAE) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/i.test(rawAE);
  const upstreamHeaders = { ...req.headers, host: `127.0.0.1:${TARGET_PORT}` };
  delete upstreamHeaders['accept-encoding'];

  const proxy = http.request({
    host: '127.0.0.1',
    port: TARGET_PORT,
    path: req.url,
    method: req.method,
    agent: upstreamAgent,
    headers: upstreamHeaders
  }, (pr) => {
    const contentType = String(pr.headers['content-type'] || '').toLowerCase();
    const isSSE = contentType.includes('text/event-stream');
    const compressible =
      isSSE || contentType.includes('application/json') || contentType.startsWith('text/');
    const useGzip =
      acceptGzip &&
      req.method !== 'HEAD' &&
      pr.statusCode === 200 &&
      !pr.headers['content-encoding'] &&
      compressible;

    const outHeaders = { ...pr.headers };
    if (useGzip) {
      delete outHeaders['content-length'];
      delete outHeaders['transfer-encoding'];
      outHeaders['content-encoding'] = 'gzip';
      const existingVary = String(outHeaders['vary'] || '');
      if (!/\baccept-encoding\b/i.test(existingVary)) {
        outHeaders['vary'] = existingVary ? `${existingVary}, Accept-Encoding` : 'Accept-Encoding';
      }
    }

    res.writeHead(pr.statusCode, outHeaders);

    let kaTimer = null;
    let hasData = false;
    let atEventBoundary = true;
    let tail = '';
    let finished = false;
    let gz = null;

    const stopKa = () => {
      if (kaTimer) {
        clearTimeout(kaTimer);
        kaTimer = null;
      }
    };

    const endDownstream = (aborted = false) => {
      if (finished) return;
      finished = true;
      stopKa();
      if (gz) {
        if (aborted || res.destroyed) {
          try { gz.destroy(); } catch {}
          if (!res.writableEnded && !res.destroyed) {
            try { res.end(); } catch {}
          }
        } else {
          try { gz.end(); } catch {}
        }
      } else if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch {}
      }
    };

    if (useGzip) {
      gz = zlib.createGzip({ level: 6 });
      gz.on('error', () => endDownstream(true));
      gz.pipe(res);
    }

    const writeDownstream = (chunk, flush = false) => {
      if (finished || res.writableEnded || res.destroyed) return;
      try {
        if (gz) {
          gz.write(chunk);
          if (flush) gz.flush(zlib.constants.Z_SYNC_FLUSH);
        } else {
          res.write(chunk);
        }
      } catch {}
    };

    const scheduleKa = () => {
      if (!isSSE || finished) return;
      stopKa();
      kaTimer = setTimeout(() => {
        if (finished || res.writableEnded || res.destroyed) return;
        if (!hasData || atEventBoundary) {
          writeDownstream(': ka\n\n', true);
        }
        scheduleKa();
      }, SSE_IDLE_KA_MS);
    };

    scheduleKa();

    pr.on('data', (chunk) => {
      if (finished || res.writableEnded || res.destroyed) return;
      hasData = true;
      if (isSSE) {
        const str = Buffer.isBuffer(chunk)
          ? chunk.subarray(Math.max(0, chunk.length - 8)).toString('utf8')
          : String(chunk).slice(-8);
        tail = (tail + str.slice(-4)).slice(-4);
        atEventBoundary = tail.endsWith('\n\n') || tail.endsWith('\r\n\r\n');
        scheduleKa();
      }
      writeDownstream(chunk, isSSE);
    });

    pr.on('end', () => endDownstream(false));
    pr.on('error', (err) => {
      if (!finished) {
        log(`Upstream response error (${req.method} ${pathname}): ${err.message}`);
      }
      endDownstream(true);
    });
    res.on('close', () => {
      if (!res.writableFinished) {
        if (!finished) {
          finished = true;
          stopKa();
        }
        if (gz && !gz.destroyed) {
          try { gz.destroy(); } catch {}
        }
        proxy.destroy();
      }
    });
  });

  proxy.on('socket', (socket) => {
    try { socket.setNoDelay(true); } catch {}
  });

  proxy.on('error', (err) => {
    if (!res.destroyed) {
      if (!res.headersSent) {
        log(`Upstream request error (${req.method} ${pathname}): ${err.message}`);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_gateway' }));
      } else if (!res.writableEnded) {
        log(`Upstream mid-stream error (${req.method} ${pathname}): ${err.message}`);
        try { res.destroy(); } catch {}
      }
    }
  });

  req.on('aborted', () => proxy.destroy());
  req.on('error', () => proxy.destroy());
  req.pipe(proxy);
}

const server = http.createServer(async (req, res) => {
  let u;
  try {
    u = new URL(req.url, 'http://internal');
  } catch {
    return sendJson(res, 400, { error: 'invalid_request', error_description: 'Malformed URL' });
  }

  const p = u.pathname;
  const base = baseUrl(req);

  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
      });
      return res.end();
    }

    if (p.startsWith('/.well-known/oauth-protected-resource')) {
      return sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp']
      });
    }

    if (p.startsWith('/.well-known/oauth-authorization-server') || p === '/.well-known/openid-configuration') {
      return sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['mcp']
      });
    }

    if (p === '/register' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err && err.statusCode === 413) {
          return sendJson(res, 413, { error: 'payload_too_large', error_description: 'Body exceeds 64KB limit' }, { Connection: 'close' });
        }
      }
      const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      const redirect_uris = rawUris.filter(isAllowedRedirectUri);
      if (rawUris.length > 0 && redirect_uris.length === 0) {
        return sendJson(res, 400, { error: 'invalid_redirect_uri' });
      }
      if (clients.size >= MAX_CLIENTS) {
        const oldest = clients.keys().next().value;
        if (oldest) clients.delete(oldest);
      }
      const client_id = 'mcp-' + crypto.randomBytes(16).toString('hex');
      const client_name = String(body.client_name || 'mcp-client').slice(0, 120);
      clients.set(client_id, { redirect_uris, name: client_name, createdAt: Date.now() });
      return sendJson(res, 201, {
        client_id,
        client_name,
        redirect_uris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      });
    }

    if (p === '/authorize' && req.method === 'GET') {
      const q = u.searchParams;
      const client_id = q.get('client_id') || '';
      const redirect_uri = q.get('redirect_uri') || '';
      const challenge = q.get('code_challenge') || '';
      const method = q.get('code_challenge_method') || '';
      const state = q.get('state') || '';
      const client = clients.get(client_id);
      if (!client) return sendJson(res, 400, { error: 'invalid_client' });
      if (!client.redirect_uris.includes(redirect_uri)) {
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'redirect_uri mismatch' });
      }
      if (!challenge || method !== 'S256') {
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' });
      }
      return sendHtml(res, 200, 'mcp-share 授权', `
<h2>mcp-share 授权</h2>
<p>应用 <b>${esc(client.name)}</b> 请求访问你共享的目录。</p>
<p>请输入访问令牌以继续：</p>
<form method="POST" action="/authorize">
  <input type="hidden" name="client_id" value="${esc(client_id)}">
  <input type="hidden" name="redirect_uri" value="${esc(redirect_uri)}">
  <input type="hidden" name="code_challenge" value="${esc(challenge)}">
  <input type="hidden" name="state" value="${esc(state)}">
  <input type="password" name="token" placeholder="访问令牌" autofocus
         style="width:100%;padding:.6em;font-size:1em;box-sizing:border-box">
  <button type="submit" style="margin-top:1em;padding:.6em 2em;font-size:1em">授权</button>
</form>`);
    }

    if (p === '/authorize' && req.method === 'POST') {
      const ip = clientIp(req);
      if (checkRateLimit(ip)) {
        return sendHtml(res, 429, '尝试过多', '<h2>失败次数过多</h2><p>请 5 分钟后再试。</p>');
      }
      const body = new URLSearchParams(await readBody(req));
      const client_id = body.get('client_id') || '';
      const redirect_uri = body.get('redirect_uri') || '';
      const challenge = body.get('code_challenge') || '';
      const state = body.get('state') || '';
      const token = body.get('token') || '';
      const client = clients.get(client_id);
      if (!client || !client.redirect_uris.includes(redirect_uri)) {
        return sendJson(res, 400, { error: 'invalid_client' });
      }
      if (!tokenMatches(token)) {
        recordAuthFailure(ip);
        return sendHtml(res, 200, '令牌错误', '<h2>令牌不正确</h2><p>请返回上一步重试。</p>');
      }
      authFails.delete(ip);
      if (codes.size >= MAX_CODES) {
        const oldest = codes.keys().next().value;
        if (oldest) codes.delete(oldest);
      }
      const code = crypto.randomBytes(24).toString('hex');
      codes.set(code, { client_id, redirect_uri, challenge, expires: Date.now() + CODE_TTL_MS });
      const sep = redirect_uri.includes('?') ? '&' : '?';
      const loc = `${redirect_uri}${sep}code=${code}${state ? '&state=' + encodeURIComponent(state) : ''}`;
      res.writeHead(302, { Location: loc });
      return res.end();
    }

    if (p === '/token' && req.method === 'POST') {
      const raw = await readBody(req);
      let body = {};
      if ((req.headers['content-type'] || '').includes('json')) {
        try { body = JSON.parse(raw); } catch {}
      } else {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
      if (body.grant_type !== 'authorization_code') {
        return sendJson(res, 400, { error: 'unsupported_grant_type' });
      }
      const rec = codes.get(body.code);
      codes.delete(body.code);
      if (!rec || rec.expires < Date.now()) return sendJson(res, 400, { error: 'invalid_grant' });
      if (rec.client_id !== body.client_id || rec.redirect_uri !== body.redirect_uri) {
        return sendJson(res, 400, { error: 'invalid_grant' });
      }
      const expected = b64url(crypto.createHash('sha256').update(String(body.code_verifier || '')).digest());
      if (expected !== rec.challenge) {
        return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
      return sendJson(res, 200, {
        access_token: MASTER,
        token_type: 'Bearer',
        expires_in: 31536000,
        scope: 'mcp'
      });
    }
  } catch (err) {
    const status = err && err.statusCode ? err.statusCode : 500;
    if (status === 413) {
      return sendJson(res, 413, { error: 'payload_too_large', error_description: 'Body exceeds 64KB limit' }, { Connection: 'close' });
    }
    log(`OAuth handler error (${p}): ${err && err.message ? err.message : err}`);
    if (!res.headersSent) return sendJson(res, status, { error: 'server_error' });
    return res.end();
  }

  proxyToGateway(req, res, p);
});

server.headersTimeout = 30000;
server.keepAliveTimeout = 65000;
server.requestTimeout = 0;

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  log(`适配层已启动: 127.0.0.1:${LISTEN_PORT} -> 127.0.0.1:${TARGET_PORT}`);
});
