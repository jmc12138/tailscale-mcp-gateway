'use strict';

// 端到端自检：OAuth 2.1 元数据 → DCR → 授权页 → PKCE → /mcp → DELETE 会话回收 → 413 限流边界
const crypto = require('crypto');
const { loadConfig } = require('./paths');

const cfg = loadConfig();
const BASE = (process.argv[2] || `http://127.0.0.1:${cfg.oauthPort || 8100}`).replace(/\/$/, '');
const TOKEN = String(cfg.token || '');

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
let failed = false;

function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!ok) failed = true;
}

(async () => {
  // 1. 元数据发现
  const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
  check('protected-resource 元数据', Array.isArray(prm.authorization_servers) && prm.authorization_servers.length === 1, prm.resource);

  const asMeta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  check('授权服务器元数据', Boolean(asMeta.authorization_endpoint && asMeta.token_endpoint && asMeta.registration_endpoint));

  // 2. DCR 注册（含非法 redirect_uri 拦截）
  const badReg = await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'evil', redirect_uris: ['javascript:alert(1)'] })
  });
  check('拦截非法 redirect_uri', badReg.status === 400);

  const bigBody = JSON.stringify({ client_name: 'big', pad: 'A'.repeat(70000) });
  const bigResp = await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: bigBody
  });
  check('超大 Body 返回 413', bigResp.status === 413);

  const redirect_uri = 'https://oauth-redirect.googleusercontent.com/r/test';
  const reg = await (await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'mcp-self-test', redirect_uris: [redirect_uri] })
  })).json();
  check('DCR 注册', Boolean(reg.client_id), reg.client_id);

  // 3. 授权页
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const qs = new URLSearchParams({
    response_type: 'code', client_id: reg.client_id, redirect_uri,
    code_challenge: challenge, code_challenge_method: 'S256', state: 'st123', scope: 'mcp'
  });
  const authPage = await fetch(`${BASE}/authorize?${qs}`);
  const pageText = await authPage.text();
  check('授权页返回表单', authPage.status === 200 && pageText.includes('name="token"'));

  // 4. 错误令牌
  const badBody = new URLSearchParams({ client_id: reg.client_id, redirect_uri, code_challenge: challenge, state: 'st123', token: 'wrong-token' });
  const badResp = await fetch(`${BASE}/authorize`, { method: 'POST', body: badBody, redirect: 'manual' });
  check('错误令牌不发放授权码', badResp.status === 200 && !(badResp.headers.get('location') || '').includes('code='));

  // 5. 正确令牌
  const okBody = new URLSearchParams({ client_id: reg.client_id, redirect_uri, code_challenge: challenge, state: 'st123', token: TOKEN });
  const okResp = await fetch(`${BASE}/authorize`, { method: 'POST', body: okBody, redirect: 'manual' });
  const loc = okResp.headers.get('location') || '';
  const code = new URL(loc).searchParams.get('code');
  check('正确令牌返回授权码', okResp.status === 302 && Boolean(code), `state=${new URL(loc).searchParams.get('state')}`);

  // 6. 换发令牌
  const tok = await (await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri, client_id: reg.client_id, code_verifier: verifier })
  })).json();
  check('换发访问令牌', tok.access_token === TOKEN && tok.token_type === 'Bearer');

  // 7. 重放拦截
  const replay = await (await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri, client_id: reg.client_id, code_verifier: verifier })
  })).json();
  check('授权码不可重放', replay.error === 'invalid_grant');

  // 8. PKCE 校验
  const ok2 = await fetch(`${BASE}/authorize`, { method: 'POST', body: okBody, redirect: 'manual' });
  const code2 = new URL(ok2.headers.get('location')).searchParams.get('code');
  const badPkce = await (await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: code2, redirect_uri, client_id: reg.client_id, code_verifier: 'wrong-verifier' })
  })).json();
  check('PKCE 校验生效', badPkce.error === 'invalid_grant');

  // 9. /mcp initialize + 立刻 DELETE 注销测试会话（不残留子进程）
  const mcp = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Authorization': `Bearer ${tok.access_token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'self-test', version: '1' } }
    })
  });
  const sid = mcp.headers.get('mcp-session-id');
  const mcpText = await mcp.text();
  check('/mcp initialize', mcp.status === 200 && mcpText.includes('"serverInfo"'));

  if (sid) {
    const del = await fetch(`${BASE}/mcp`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${tok.access_token}`, 'Mcp-Session-Id': sid }
    });
    check('/mcp DELETE 回收测试会话', del.status >= 200 && del.status < 300, `status=${del.status}`);
  }

  // 10. 无令牌 401
  const noauth = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } } })
  });
  check('/mcp 无令牌 401', noauth.status === 401);

  console.log(failed ? '\n存在失败项' : '\n全部通过');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('ERROR', err.message);
  process.exit(1);
});
