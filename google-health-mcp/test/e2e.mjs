// Worker 全体を wrangler dev (workerd) で動かし、Google の窓口を偽物に差し替えて、
// claude.ai がたどる流れ (登録 → 同意 → Google サインイン → トークン → MCP → 更新) を通す。
//   npm run test:e2e
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const b64url = (b) => Buffer.from(b).toString('base64url');
const idToken = (claims) => `h.${b64url(JSON.stringify(claims))}.s`;

// Worker は wrangler dev で test/e2e-worker.js (Google の偽物つき) を動かす
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = BASE;
const ctl = (o) => fetch(`${BASE}/__fake_google`, { method: 'POST', body: JSON.stringify(o) }).then((r) => r.json());

// 簡単なクッキー入れ
const jar = new Map();
function keep(res) {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [kv, ...attrs] = c.split(';');
    const i = kv.indexOf('=');
    const name = kv.slice(0, i).trim();
    const value = kv.slice(i + 1).trim();
    if (/max-age=0/i.test(attrs.join(';')) || value === '') jar.delete(name);
    else jar.set(name, value);
  }
  return res;
}
const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
const go = async (path, init = {}) =>
  keep(await fetch(BASE + path, { redirect: 'manual', ...init, headers: { Cookie: cookie(), ...(init.headers || {}) } }));

async function authorize({ expectStatus } = {}) {
  const reg = await (
    await go('/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    })
  ).json();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', scope: 'health:read', resource: `${ORIGIN}/mcp` });
  let r = await go(`/authorize?${q}`);
  assert.equal(r.status, 200);
  const handle = /name="handle" value="([^"]+)"/.exec(await r.text())[1];
  r = await go('/authorize', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ handle, decision: 'approve' }) });
  assert.equal(r.status, 302);
  const g = new URL(r.headers.get('Location'));
  assert.equal(g.host, 'accounts.google.com');
  r = await go(`/callback?${new URLSearchParams({ code: 'google-code', state: g.searchParams.get('state') })}`);
  if (expectStatus) {
    assert.equal(r.status, expectStatus);
    return { page: await r.text() };
  }
  assert.equal(r.status, 302, await r.clone().text());
  const back = new URL(r.headers.get('Location'));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'st-1');
  const tok = await (
    await go('/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
    })
  ).json();
  return { tok, clientId: reg.client_id };
}

const mcp = async (token, msg) => {
  const r = await go('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(msg) });
  return { status: r.status, body: r.status === 200 ? await r.json() : await r.text() };
};

// E2E_EXTERNAL=1 なら、すでに動いている wrangler dev を使う
const dev = process.env.E2E_EXTERNAL ? null : spawn('node_modules/.bin/wrangler', ['dev', '-c', 'test/wrangler.e2e.jsonc', '--port', String(PORT), '--ip', '127.0.0.1'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: true, // 終わったらプロセスグループごと止める
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
});
let log = '';
dev?.stdout.on('data', (d) => (log += d));
dev?.stderr.on('data', (d) => (log += d));
for (let i = 0; ; i++) {
  if (i > 60) throw new Error('wrangler dev did not start\n' + log);
  await new Promise((r) => setTimeout(r, 1000));
  try {
    if ((await fetch(BASE + '/')).ok) break;
  } catch {}
}

try {
  // 1. 接続 (Google サインインまで) → トークン
  const { tok, clientId } = await authorize();
  assert.ok(tok.access_token, JSON.stringify(tok));
  assert.ok(tok.refresh_token);
  assert.ok(tok.expires_in > 3000 && tok.expires_in <= 3599 - 120, `expires_in=${tok.expires_in}`);
  console.log('ok 接続とトークン発行 (expires_in', tok.expires_in, ')');

  // 2. MCP の呼び出し
  let r = await mcp(tok.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(r.body.result.serverInfo.name, 'google-health-mcp');
  r = await mcp(tok.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_activity', arguments: { start_date: '2026-12-21', end_date: '2026-12-21' } } });
  const sc = r.body.result.structuredContent;
  assert.deepEqual(sc.days, [{ date: '2026-12-21', steps: 10432 }]);
  assert.equal(sc.exercises[0].distance_km, 5);
  assert.equal(sc.exercises[0].duration_min, 30);
  console.log('ok get_activity:', JSON.stringify(sc));

  // 3. トークンが無い・偽物
  r = await mcp('nope', { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(r.status, 401);
  console.log('ok 偽のトークンは 401');

  // 4. 更新: Google のトークンも取り直され、新しいトークンで読める
  const ref = await (
    await go('/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: clientId }) })
  ).json();
  assert.ok(ref.access_token, JSON.stringify(ref));
  await ctl({ clearCalls: true });
  r = await mcp(ref.access_token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_daily_steps', arguments: { start_date: '2026-12-21' } } });
  assert.equal(r.body.result.structuredContent.days[0].steps, 10432);
  const calls = (await ctl({})).calls;
  assert.equal(calls.find((c) => c.url.includes('health.googleapis.com')).auth, 'Bearer g-access-2');
  console.log('ok 更新後は新しい Google トークンで読む');

  // 5. Google 側で取り消されたら、更新は invalid_grant になる
  await ctl({ refreshFails: true });
  let res = await go('/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: ref.refresh_token, client_id: clientId }) });
  let j = await res.json();
  assert.equal(res.status, 400);
  assert.equal(j.error, 'invalid_grant');
  await ctl({ refreshFails: false });
  console.log('ok Google が取り消すと invalid_grant');

  // 6. 許可していないアカウントは断る
  await ctl({ email: 'someone@example.com' });
  const { page } = await authorize({ expectStatus: 403 });
  assert.match(page, /許可されていません/);
  console.log('ok 許可していないアカウントは 403');

  console.log('\nall e2e checks passed');
} catch (e) {
  console.error(log.split('\n').filter((l) => /error|exception/i.test(l)).slice(-20).join('\n'));
  throw e;
} finally {
  if (dev) process.kill(-dev.pid, 'SIGTERM');
}
