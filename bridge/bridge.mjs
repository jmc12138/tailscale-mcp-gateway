import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

function envNum(name, fallback, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

const MCP_URL = process.env.MCP_URL;
const MCP_AUTH_HEADER = process.env.MCP_AUTH_HEADER || '';
const FAST_TIMEOUT_MS = envNum('MCP_FAST_TIMEOUT_MS', 15000, 1000);
const REQUEST_TIMEOUT_MS = envNum('MCP_REQUEST_TIMEOUT_MS', 95000, 1000);
const SSE_DRAIN_GRACE_MS = envNum('MCP_SSE_DRAIN_GRACE_MS', 300, 0);
const MAX_CONCURRENCY = envNum('MCP_MAX_CONCURRENCY', 8, 1);
const UI_CACHE_TTL_MS = envNum('MCP_UI_CACHE_TTL_MS', 30 * 60 * 1000, 0);
const META_CACHE_TTL_MS = envNum('MCP_META_CACHE_TTL_MS', 5 * 60 * 1000, 0);
const CACHE_MAX_ENTRIES = envNum('MCP_CACHE_MAX_ENTRIES', 32, 4);
const SLOW_LOG_MS = envNum('MCP_SLOW_LOG_MS', 5000, 500);
const LOG_MAX_BYTES = envNum('MCP_LOG_MAX_BYTES', 1024 * 1024, 65536);
const LOG_FILE =
  process.env.MCP_BRIDGE_LOG_FILE ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge.log');
const IP_FAMILY_RAW = (process.env.MCP_IP_FAMILY || '4').trim().toLowerCase();
const IP_FAMILY = IP_FAMILY_RAW === '6' ? 6 : IP_FAMILY_RAW === '0' || IP_FAMILY_RAW === 'auto' ? 0 : 4;

if (IP_FAMILY === 4) {
  dns.setDefaultResultOrder('ipv4first');
}

if (!MCP_URL) {
  process.stderr.write('[mcp-bridge] Missing MCP_URL environment variable\n');
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(MCP_URL);
} catch (err) {
  process.stderr.write(`[mcp-bridge] Invalid MCP_URL: ${err.message}\n`);
  process.exit(1);
}

const isHttps = parsedUrl.protocol === 'https:';
const transportMod = isHttps ? https : http;
const agentOpts = {
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: Math.max(8, MAX_CONCURRENCY + 2),
  maxFreeSockets: 4,
};
if (IP_FAMILY === 4 || IP_FAMILY === 6) {
  agentOpts.family = IP_FAMILY;
}
const agent = new transportMod.Agent(agentOpts);

const FAST_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
  'ping',
]);

let sessionId = null;
let hasInitialized = false;
let cachedInitParams = {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'tailscale-mcp-bridge', version: '2.0.0' },
};
let initChain = Promise.resolve();
let reinitInFlight = null;

// Static resource & metadata LRU cache + in-flight request deduplication
const responseCache = new Map(); // key -> { result, expiresAt, kind }
const cacheInFlight = new Map(); // key -> Promise<{ result?, error? }>

// Concurrency limiter for upstream calls (prevents head-of-line blocking across conversations)
let activeUpstream = 0;
const slotWaiters = [];

function acquireSlot() {
  if (activeUpstream < MAX_CONCURRENCY) {
    activeUpstream += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    slotWaiters.push(() => {
      activeUpstream += 1;
      resolve();
    });
  });
}

function releaseSlot() {
  activeUpstream = Math.max(0, activeUpstream - 1);
  if (slotWaiters.length > 0 && activeUpstream < MAX_CONCURRENCY) {
    const next = slotWaiters.shift();
    if (next) next();
  }
}

let logBytes = -1;

function appendLogFile(line) {
  if (!LOG_FILE || LOG_FILE === 'none') return;
  try {
    if (logBytes < 0) {
      logBytes = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0;
    }
    const len = Buffer.byteLength(line, 'utf8');
    if (logBytes + len >= LOG_MAX_BYTES) {
      const oldPath = `${LOG_FILE}.old`;
      try { fs.unlinkSync(oldPath); } catch {}
      try { fs.renameSync(LOG_FILE, oldPath); } catch {}
      logBytes = 0;
    }
    fs.appendFileSync(LOG_FILE, line, 'utf8');
    logBytes += len;
  } catch {}
}

function log(msg) {
  const line = `[mcp-bridge] ${new Date().toISOString()} [pid=${process.pid}] ${msg}\n`;
  process.stderr.write(line);
  appendLogFile(line);
}

function sendStdout(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getCacheSpec(msg) {
  if (!msg || msg.id === undefined || msg.id === null) return null;
  if (
    msg.method === 'resources/read' &&
    UI_CACHE_TTL_MS > 0 &&
    typeof msg.params?.uri === 'string' &&
    msg.params.uri.startsWith('ui://')
  ) {
    return { key: `ui:${msg.params.uri}`, ttlMs: UI_CACHE_TTL_MS, kind: 'ui' };
  }
  if (
    META_CACHE_TTL_MS > 0 &&
    (msg.method === 'tools/list' ||
      msg.method === 'resources/list' ||
      msg.method === 'resources/templates/list') &&
    !msg.params?.cursor
  ) {
    return { key: `meta:${msg.method}`, ttlMs: META_CACHE_TTL_MS, kind: 'meta' };
  }
  return null;
}

function cacheGet(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    responseCache.delete(key);
    return null;
  }
  // Touch LRU order
  responseCache.delete(key);
  responseCache.set(key, entry);
  return entry;
}

function cacheSet(key, result, ttlMs, kind) {
  if (ttlMs <= 0) return;
  responseCache.delete(key);
  while (responseCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest === undefined) break;
    responseCache.delete(oldest);
  }
  responseCache.set(key, { result, expiresAt: Date.now() + ttlMs, kind });
}

function clearCacheByKind(kind = null) {
  if (!kind) {
    responseCache.clear();
    return;
  }
  for (const [k, v] of responseCache) {
    if (v.kind === kind) responseCache.delete(k);
  }
}

function handleServerNotificationInvalidation(parsed) {
  if (!parsed || !parsed.method) return;
  if (parsed.method === 'notifications/tools/list_changed') {
    responseCache.delete('meta:tools/list');
  } else if (parsed.method === 'notifications/resources/list_changed') {
    responseCache.delete('meta:resources/list');
    responseCache.delete('meta:resources/templates/list');
    clearCacheByKind('ui');
  } else if (parsed.method === 'notifications/resources/updated' && typeof parsed.params?.uri === 'string') {
    responseCache.delete(`ui:${parsed.params.uri}`);
  }
}

function postMcpOnce(payload, { useSession = true, onMessage = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payload);
    const usedSessionId = useSession && sessionId ? sessionId : null;
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Accept-Encoding': 'gzip',
      'Content-Length': Buffer.byteLength(bodyStr, 'utf8'),
      'Connection': 'keep-alive',
    };
    if (MCP_AUTH_HEADER) {
      headers['Authorization'] = MCP_AUTH_HEADER;
    }
    if (usedSessionId) {
      headers['Mcp-Session-Id'] = usedSessionId;
    }

    let settled = false;
    let emittedAnyResponse = false;
    let gotHeaders = false;
    let gotExpectedResult = false;
    let drainGraceTimer = null;
    let activeStream = null;

    const cleanupTimers = () => {
      clearTimeout(overallTimer);
      clearTimeout(drainGraceTimer);
    };

    const finishOk = (result) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const outErr = err instanceof Error ? err : new Error(String(err));
      if (outErr.emittedAnyResponse === undefined) {
        outErr.emittedAnyResponse = emittedAnyResponse;
      }
      if (outErr.gotHeaders === undefined) {
        outErr.gotHeaders = gotHeaders;
      }
      if (outErr.reusedSocket === undefined) {
        outErr.reusedSocket = Boolean(req?.reusedSocket);
      }
      if (outErr.usedSessionId === undefined) {
        outErr.usedSessionId = usedSessionId;
      }
      reject(outErr);
    };

    const reqOpts = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'POST',
      headers,
      agent,
    };
    if (IP_FAMILY === 4 || IP_FAMILY === 6) {
      reqOpts.family = IP_FAMILY;
    }

    const req = transportMod.request(reqOpts, (res) => {
      gotHeaders = true;
      const statusCode = res.statusCode || 0;
      const respSessionId = res.headers['mcp-session-id'] || null;
      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      const contentEncoding = String(res.headers['content-encoding'] || '').toLowerCase();

      if (statusCode === 202 || statusCode === 204) {
        res.resume();
        res.on('end', () => finishOk({ statusCode, sessionId: respSessionId, messages: [] }));
        res.on('close', () => {
          if (!settled) finishErr(new Error(`HTTP ${statusCode} stream closed prematurely`));
        });
        res.on('error', (err) => finishErr(err));
        return;
      }

      const messages = [];
      let stream = res;
      if (contentEncoding.includes('gzip')) {
        stream = res.pipe(zlib.createGunzip());
      } else if (contentEncoding.includes('deflate')) {
        stream = res.pipe(zlib.createInflate());
      }
      activeStream = stream;

      if (stream !== res) {
        res.on('error', (err) => {
          if (gotExpectedResult) {
            finishOk({ statusCode, sessionId: respSessionId, messages });
          } else {
            finishErr(err);
          }
        });
      }

      if (statusCode < 200 || statusCode >= 300) {
        let errText = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => {
          if (errText.length < 4096) errText += chunk;
        });
        stream.on('end', () => {
          const err = new Error(`HTTP ${statusCode}: ${errText.slice(0, 300)}`);
          err.statusCode = statusCode;
          err.emittedAnyResponse = emittedAnyResponse;
          finishErr(err);
        });
        stream.on('close', () => {
          if (!settled) {
            const err = new Error(`HTTP ${statusCode}: stream closed prematurely`);
            err.statusCode = statusCode;
            finishErr(err);
          }
        });
        stream.on('error', (err) => finishErr(err));
        return;
      }

      if (contentType.includes('text/event-stream')) {
        const expectedId =
          payload && payload.id !== undefined && payload.id !== null ? payload.id : null;
        const decoder = new StringDecoder('utf8');
        const pendingChunks = [];
        let tail = '';

        const processEvents = (flush = false) => {
          if (pendingChunks.length === 0) return;
          const combined = pendingChunks.join('');
          pendingChunks.length = 0;
          const normalized = combined.replace(/\r\n/g, '\n');
          const parts = normalized.split('\n\n');
          const remainder = flush ? '' : parts.pop() || '';
          if (remainder) {
            pendingChunks.push(remainder);
            tail = remainder.slice(-4);
          } else {
            tail = '';
          }

          for (const block of parts) {
            if (!block.trim()) continue;
            const dataLines = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (dataLines.length === 0) continue;
            const dataStr = dataLines.join('\n').trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const parsed = JSON.parse(dataStr);
              handleServerNotificationInvalidation(parsed);
              messages.push(parsed);
              if (onMessage) {
                emittedAnyResponse = true;
                onMessage(parsed);
              }
              if (
                expectedId !== null &&
                parsed &&
                parsed.id === expectedId &&
                ('result' in parsed || 'error' in parsed)
              ) {
                gotExpectedResult = true;
              }
            } catch (parseErr) {
              log(`Failed to parse SSE JSON: ${parseErr.message}`);
            }
          }
        };

        stream.on('data', (chunk) => {
          const piece = decoder.write(chunk);
          if (!piece) return;
          const probe = tail + piece;
          pendingChunks.push(piece);
          if (probe.includes('\n\n') || probe.includes('\r\n\r\n')) {
            processEvents(false);
          } else {
            tail = probe.slice(-4);
          }
          if (gotExpectedResult && !drainGraceTimer) {
            // Allow the server a brief moment to close cleanly so the keep-alive TLS socket is reused.
            drainGraceTimer = setTimeout(() => {
              finishOk({ statusCode, sessionId: respSessionId, messages });
              if (stream !== res && !stream.destroyed) {
                try { stream.destroy(); } catch {}
              }
              req.destroy();
            }, SSE_DRAIN_GRACE_MS);
          }
        });

        stream.on('end', () => {
          const rest = decoder.end();
          if (rest) pendingChunks.push(rest);
          processEvents(true);
          finishOk({ statusCode, sessionId: respSessionId, messages });
        });

        stream.on('close', () => {
          if (gotExpectedResult) {
            finishOk({ statusCode, sessionId: respSessionId, messages });
          } else if (!settled) {
            finishErr(new Error('SSE stream closed before response completed'));
          }
        });

        stream.on('error', (err) => {
          if (gotExpectedResult) {
            finishOk({ statusCode, sessionId: respSessionId, messages });
          } else {
            finishErr(err);
          }
        });
        return;
      }

      const bodyChunks = [];
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        bodyChunks.push(chunk);
      });
      stream.on('end', () => {
        const trimmed = bodyChunks.join('').trim();
        if (trimmed) {
          try {
            const parsed = JSON.parse(trimmed);
            const list = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of list) {
              handleServerNotificationInvalidation(item);
              messages.push(item);
              if (onMessage) {
                emittedAnyResponse = true;
                onMessage(item);
              }
            }
          } catch (parseErr) {
            finishErr(new Error(`Invalid JSON response: ${parseErr.message}`));
            return;
          }
        }
        finishOk({ statusCode, sessionId: respSessionId, messages });
      });
      stream.on('close', () => {
        if (!settled) {
          finishErr(new Error('JSON response stream closed prematurely'));
        }
      });
      stream.on('error', (err) => finishErr(err));
    });

    req.on('socket', (socket) => {
      try {
        socket.setNoDelay(true);
      } catch {}
    });

    const overallTimer = setTimeout(() => {
      const err = new Error(`Request timeout after ${timeoutMs}ms`);
      err.isTimeout = true;
      if (activeStream && !activeStream.destroyed) {
        try { activeStream.destroy(); } catch {}
      }
      req.destroy(err);
      finishErr(err);
    }, timeoutMs);

    req.on('error', (err) => {
      if (gotExpectedResult) {
        return;
      }
      finishErr(err);
    });

    req.write(bodyStr, 'utf8');
    req.end();
  });
}

async function postMcp(payload, opts = {}) {
  try {
    return await postMcpOnce(payload, opts);
  } catch (err) {
    // Transparently retry once if a pooled keep-alive socket was closed by upstream before headers arrived.
    const isStaleSocket =
      err &&
      err.reusedSocket &&
      !err.gotHeaders &&
      !err.emittedAnyResponse &&
      /ECONNRESET|EPIPE|socket hang up|TLS/i.test(`${err.code || ''} ${err.message || ''}`);
    if (isStaleSocket) {
      log(`Stale keep-alive socket on ${payload.method || 'request'}, retrying on fresh connection`);
      return await postMcpOnce(payload, opts);
    }
    throw err;
  }
}

function isRetryableError(err) {
  if (!err || err.emittedAnyResponse) return false;
  if (
    err.statusCode === 404 ||
    err.statusCode === 400 ||
    err.statusCode === 502 ||
    err.statusCode === 503 ||
    err.statusCode === 504
  ) {
    return true;
  }
  const msg = `${err.code || ''} ${err.message || ''} ${err.cause?.message || ''} ${err.cause?.code || ''}`;
  return /fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR|socket|timeout|terminated|session|closed before/i.test(
    msg
  );
}

async function postWithTransientRetry(payload, opts, maxAttempts = 2) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await postMcp(payload, opts);
    } catch (err) {
      lastErr = err;
      const isSessionErr = err.statusCode === 400 || err.statusCode === 404;
      if (attempt < maxAttempts && !isSessionErr && isRetryableError(err)) {
        log(`Transient error on ${payload.method || 'request'} (attempt ${attempt}/${maxAttempts}): ${err.message}`);
        await sleep(300 * attempt);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function reinitialize(reason, failedSessionId = undefined) {
  if (reinitInFlight) {
    return reinitInFlight;
  }
  if (failedSessionId && sessionId && sessionId !== failedSessionId) {
    log(`Skipping reinitialize (${reason}); session already rotated by concurrent request`);
    return;
  }

  reinitInFlight = (async () => {
    log(`Reinitializing remote MCP session (${reason})`);
    sessionId = null;
    clearCacheByKind('meta');

    const initReq = {
      jsonrpc: '2.0',
      id: `reinit-${Date.now()}`,
      method: 'initialize',
      params: cachedInitParams,
    };
    const initRes = await postWithTransientRetry(
      initReq,
      { useSession: false, timeoutMs: FAST_TIMEOUT_MS },
      2
    );
    if (initRes.sessionId) {
      sessionId = initRes.sessionId;
    }

    await postWithTransientRetry(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { useSession: true, timeoutMs: FAST_TIMEOUT_MS },
      2
    );
    log(`Remote MCP session reinitialized (sessionId=${sessionId ? 'present' : 'none'})`);
  })();

  try {
    await reinitInFlight;
  } finally {
    reinitInFlight = null;
  }
}

async function sendWithSessionRecovery(msg, { isNotification, timeoutMs, onMessage }) {
  let emittedResultForId = false;
  const isSafeReadMethod = FAST_METHODS.has(msg.method) || msg.method === 'resources/read';
  const t0 = Date.now();
  const label =
    msg.method === 'tools/call' && msg.params?.name
      ? `tools/call:${msg.params.name}`
      : msg.method || 'message';

  const trySend = async () => {
    if (reinitInFlight) {
      await reinitInFlight;
    }
    await postWithTransientRetry(
      msg,
      {
        useSession: true,
        timeoutMs,
        onMessage: (m) => {
          if (!isNotification && m.id === msg.id) {
            emittedResultForId = true;
          }
          onMessage(m);
        },
      },
      isSafeReadMethod ? 2 : 1
    );
    if (!isNotification && !emittedResultForId) {
      throw new Error('Remote MCP returned no JSON-RPC response for request');
    }
  };

  try {
    await trySend();
    const dt = Date.now() - t0;
    if (dt >= SLOW_LOG_MS) {
      log(`Slow request ${label} took ${dt}ms`);
    }
    return { emittedResultForId };
  } catch (err) {
    if (!emittedResultForId && isRetryableError(err)) {
      const isSessionErr = err.statusCode === 400 || err.statusCode === 404;
      const isGatewayErr = err.statusCode === 502 || err.statusCode === 503 || err.statusCode === 504;
      // Never re-execute a non-idempotent tools/call or nuke the shared session after a slow-command timeout.
      if (err.isTimeout && !isSafeReadMethod) {
        log(`Timeout on ${label} after ${Date.now() - t0}ms (not retrying non-idempotent call)`);
        throw Object.assign(err, { emittedResultForId });
      }
      if ((isGatewayErr || (!isSessionErr && !err.gotHeaders && !err.isTimeout)) && sessionId && !isSafeReadMethod) {
        try {
          log(`Transient upstream error on ${label}, retrying once on current session: ${err.message}`);
          await sleep(isGatewayErr ? 800 : 250);
          await trySend();
          return { emittedResultForId };
        } catch (err2) {
          err = err2;
        }
      }
      if (!emittedResultForId && isRetryableError(err) && hasInitialized && (!err.isTimeout || isSafeReadMethod)) {
        await reinitialize(err.message, err.usedSessionId);
        await trySend();
        return { emittedResultForId };
      }
    }
    throw Object.assign(err, { emittedResultForId });
  }
}

async function handleCacheableRequest(msg, spec) {
  const cached = cacheGet(spec.key);
  if (cached) {
    sendStdout({ jsonrpc: '2.0', id: msg.id, result: cached.result });
    return;
  }

  let pending = cacheInFlight.get(spec.key);
  if (!pending) {
    const timeoutMs = FAST_METHODS.has(msg.method) ? FAST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
    pending = (async () => {
      await acquireSlot();
      try {
        // Re-check cache after acquiring slot in case another request just populated it.
        const nowCached = cacheGet(spec.key);
        if (nowCached) {
          return { result: nowCached.result };
        }
        let matched = null;
        await sendWithSessionRecovery(msg, {
          isNotification: false,
          timeoutMs,
          onMessage: (m) => {
            if (m && m.id === msg.id && ('result' in m || 'error' in m)) {
              matched = m;
            } else {
              // Forward any server notifications riding this stream
              sendStdout(m);
            }
          },
        });
        if (!matched) {
          throw new Error('Remote MCP returned no JSON-RPC response for cached request');
        }
        if ('result' in matched) {
          cacheSet(spec.key, matched.result, spec.ttlMs, spec.kind);
          log(`Cached ${spec.key} (ttl=${Math.round(spec.ttlMs / 1000)}s)`);
          return { result: matched.result };
        }
        return { error: matched.error };
      } finally {
        releaseSlot();
      }
    })();
    cacheInFlight.set(spec.key, pending);
    pending.finally(() => {
      if (cacheInFlight.get(spec.key) === pending) {
        cacheInFlight.delete(spec.key);
      }
    }).catch(() => {});
  }

  try {
    const outcome = await pending;
    if ('result' in outcome) {
      sendStdout({ jsonrpc: '2.0', id: msg.id, result: outcome.result });
    } else {
      sendStdout({ jsonrpc: '2.0', id: msg.id, error: outcome.error });
    }
  } catch (err) {
    log(`Cached request failed for ${spec.key}: ${err.message}`);
    sendStdout({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32000, message: `Bridge request failed: ${err.message}` },
    });
  }
}

async function handleIncomingMessage(msg) {
  const isNotification = msg.id === undefined || msg.id === null;

  if (msg.method === 'initialize') {
    if (msg.params && typeof msg.params === 'object') {
      cachedInitParams = msg.params;
    }
    initChain = initChain.then(async () => {
      let emittedInitResult = false;
      try {
        sessionId = null;
        clearCacheByKind(null);
        const res = await postWithTransientRetry(
          msg,
          {
            useSession: false,
            timeoutMs: FAST_TIMEOUT_MS,
            onMessage: (m) => {
              if (!isNotification && m.id === msg.id) {
                emittedInitResult = true;
              }
              sendStdout(m);
            },
          },
          3
        );
        if (res.sessionId) {
          sessionId = res.sessionId;
        }
        hasInitialized = true;
        log(
          `Initialized session (sessionId=${sessionId ? 'present' : 'none'}, family=${IP_FAMILY}, concurrency=${MAX_CONCURRENCY})`
        );
      } catch (err) {
        log(`Initialize failed: ${err.message}`);
        if (!isNotification && !emittedInitResult) {
          sendStdout({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: `Bridge initialize failed: ${err.message}` },
          });
        }
      }
    });
    await initChain;
    return;
  }

  if (msg.method === 'notifications/initialized') {
    initChain = initChain.then(async () => {
      try {
        await postWithTransientRetry(
          msg,
          { useSession: true, timeoutMs: FAST_TIMEOUT_MS },
          2
        );
      } catch (err) {
        log(`notifications/initialized failed: ${err.message}`);
      }
    });
    await initChain;
    return;
  }

  await initChain;

  // Serve cacheable static resources (ui://...) & metadata with in-flight deduplication
  const cacheSpec = getCacheSpec(msg);
  if (cacheSpec) {
    await handleCacheableRequest(msg, cacheSpec);
    return;
  }

  const bypassSlots = msg.method === 'notifications/cancelled';
  if (!bypassSlots) {
    await acquireSlot();
  }

  const timeoutMs = FAST_METHODS.has(msg.method) ? FAST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
  let emittedResultForId = false;
  try {
    const res = await sendWithSessionRecovery(msg, {
      isNotification,
      timeoutMs,
      onMessage: (m) => {
        if (!isNotification && m.id === msg.id) {
          emittedResultForId = true;
        }
        sendStdout(m);
      },
    });
    emittedResultForId = res.emittedResultForId;
  } catch (err) {
    log(`Request failed for ${msg.method || 'message'}: ${err.message}`);
    if (!isNotification && !emittedResultForId && !err.emittedResultForId) {
      sendStdout({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: `Bridge request failed: ${err.message}` },
      });
    }
  } finally {
    if (!bypassSlots) {
      releaseSlot();
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let inFlight = 0;
let stdinClosed = false;
let exiting = false;

function deleteSessionBestEffort(timeoutMs = 1500) {
  if (!sessionId) return Promise.resolve();
  const sid = sessionId;
  sessionId = null;
  return new Promise((resolve) => {
    const headers = { 'Mcp-Session-Id': sid };
    if (MCP_AUTH_HEADER) {
      headers['Authorization'] = MCP_AUTH_HEADER;
    }
    const reqOpts = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'DELETE',
      headers,
      agent,
    };
    if (IP_FAMILY === 4 || IP_FAMILY === 6) {
      reqOpts.family = IP_FAMILY;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const req = transportMod.request(reqOpts, (res) => {
      res.resume();
      res.on('end', finish);
      res.on('error', finish);
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish();
    }, timeoutMs);
    req.on('error', finish);
    req.end();
  });
}

function shutdownAndExit(code = 0) {
  if (exiting) return;
  exiting = true;
  deleteSessionBestEffort(1500)
    .catch(() => {})
    .finally(() => {
      agent.destroy();
      process.exit(code);
    });
}

function maybeExit() {
  if (stdinClosed && inFlight === 0) {
    shutdownAndExit(0);
  }
}

process.on('SIGINT', () => shutdownAndExit(0));
process.on('SIGTERM', () => shutdownAndExit(0));

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    log(`Invalid JSON on stdin: ${err.message}`);
    return;
  }

  inFlight += 1;
  Promise.resolve()
    .then(() => handleIncomingMessage(msg))
    .catch((err) => {
      log(`Unhandled error: ${err.message}`);
    })
    .finally(() => {
      inFlight -= 1;
      maybeExit();
    });
});

rl.on('close', () => {
  stdinClosed = true;
  maybeExit();
});

process.on('uncaughtException', (err) => {
  log(`uncaughtException: ${err.stack || err.message}`);
});

process.on('unhandledRejection', (reason) => {
  log(`unhandledRejection: ${reason}`);
});
