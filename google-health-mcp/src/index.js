// Google Health API の歩数と運動の記録を返す、自分専用のリモート MCP サーバー。
//
// 役割は二つ:
//  - claude.ai (MCP クライアント) に対しては OAuth 2.1 の認可サーバーとして振る舞う
//    (動的クライアント登録・トークン発行は @cloudflare/workers-oauth-provider が受け持つ)。
//  - 認可の途中で Google にサインインしてもらい、受け取った Google のトークンを
//    暗号化された props に入れておき、/mcp の呼び出しでそれを使って Google Health API を読む。

import OAuthProvider, { AuthorizationError, CimdFetchError, OAuthError, authorizationErrorRedirect } from '@cloudflare/workers-oauth-provider';
import { exchangeCode, googleAuthorizeUrl, refreshAccessToken, s256, getIdentity, GoogleError } from './google.js';
import { handleMcpRequest, SERVER_INFO } from './mcp.js';

const MCP_SCOPE = 'health:read';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title, body, status = 200, headers = new Headers()) {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(
    `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#16181b}
h1{font-size:24px;line-height:1.2}button{font:inherit;min-height:44px;padding:0 18px;border-radius:10px;border:1px solid #ccc;background:#f3f4f6;cursor:pointer}
button.pri{background:#e5412d;border-color:#e5412d;color:#fff}.warn{background:#fff4e5;border-left:4px solid #e59a2d;padding:8px 12px}
code{background:#f3f4f6;padding:1px 4px;border-radius:4px}</style>
<h1>${esc(title)}</h1>${body}</html>`,
    { status, headers }
  );
}

function allowedEmails(env) {
  return String(env.ALLOWED_GOOGLE_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const callbackUrl = (req) => new URL('/callback', req.url).toString();

function consentPage(details, handle) {
  const name = esc(details.clientName || '名前のないアプリ');
  const origin = details.clientDomain
    ? `発行元: <strong>${esc(details.clientDomain)}</strong>`
    : 'このアプリは自分で登録したもので、名前は確認されていません。';
  return `<p><strong>${name}</strong> が、あなたの Google Health の歩数と運動の記録を読もうとしています。</p>
<p>${origin}<br>アクセスの送り先: <strong>${esc(details.redirectHost)}</strong></p>
${details.redirectIsLoopback ? '<p class="warn">この端末のアプリへ送られます。自分で接続を始めたときだけ続けてください。</p>' : ''}
<p>許可すると Google のサインイン画面に移ります。読み取りのみで、データを書き換えることはありません。</p>
<form method="post">
  <input type="hidden" name="handle" value="${esc(handle)}">
  <p><button class="pri" name="decision" value="approve">許可して Google にサインイン</button> <button name="decision" value="deny">許可しない</button></p>
</form>`;
}

async function authorizeGet(req, env) {
  const oauth = env.OAUTH_PROVIDER;
  const request = await oauth.parseAuthRequest(req);
  const details = await oauth.describeConsent(request);
  const consent = await oauth.beginConsent(request);
  return page('Google Health への接続', consentPage(details, consent.handle), 200, consent.headers);
}

async function authorizePost(req, env) {
  const oauth = env.OAUTH_PROVIDER;
  const form = await req.formData();
  const handle = String(form.get('handle') || '');
  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(req, handle);
    denied.headers.set('Location', denied.redirectTo);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(req, handle, { scope: [MCP_SCOPE] });
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier },
    headers: approved.headers,
  });
  headers.set(
    'Location',
    googleAuthorizeUrl({ clientId: env.GOOGLE_CLIENT_ID, redirectUri: callbackUrl(req), state, codeChallenge: await s256(verifier) })
  );
  return new Response(null, { status: 302, headers });
}

async function callback(req, env) {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(req.url);
  const { request: original, data, headers } = await oauth.finishUpstream(req);
  if (url.searchParams.get('error') || !url.searchParams.get('code')) {
    headers.set('Location', authorizationErrorRedirect(original, 'access_denied'));
    return new Response(null, { status: 302, headers });
  }

  const g = await exchangeCode({
    code: url.searchParams.get('code'),
    verifier: data.verifier,
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: callbackUrl(req),
  });

  const allow = allowedEmails(env);
  if (!g.email || !g.emailVerified || !allow.includes(g.email)) {
    return page(
      '接続できません',
      `<p>この Google アカウント (${esc(g.email || '不明')}) は、このサーバーの利用を許可されていません。</p>
<p>サーバーの設定 <code>ALLOWED_GOOGLE_EMAILS</code> に入れたアカウントでサインインしてください。</p>`,
      403,
      headers
    );
  }
  if (!String(g.scope).includes('googlehealth.activity_and_fitness.readonly')) {
    return page(
      '接続できません',
      '<p>Google のサインイン画面で「アクティビティとフィットネス」のデータの読み取りが許可されませんでした。もう一度接続し、チェックを入れて許可してください。</p>',
      403,
      headers
    );
  }
  if (!g.refreshToken) {
    return page('接続できません', '<p>Google からリフレッシュトークンを受け取れませんでした。もう一度接続してください。</p>', 502, headers);
  }

  // Google Health アプリにまだサインインしていない (Fitbit を移行していない) と、
  // OAuth は通っても API が使えない。ここで確かめて、分かりやすく伝える。
  try {
    await getIdentity({ accessToken: g.accessToken });
  } catch (e) {
    if (e instanceof GoogleError && e.status >= 400 && e.status < 500) {
      return page(
        'Google Health の準備ができていません',
        `<p>Google Health API にアクセスできませんでした (${esc(e.message)})。</p>
<p>スマホの Google Health アプリにこの Google アカウントでサインインし、Fitbit アカウントの移行を済ませてから、もう一度接続してください。</p>`,
        403,
        headers
      );
    }
    throw e;
  }

  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: g.sub || g.email,
    metadata: { label: g.email },
    scope: [MCP_SCOPE],
    props: {
      email: g.email,
      google: {
        accessToken: g.accessToken,
        refreshToken: g.refreshToken,
        expiresAt: g.expiresAt,
        refreshExpiresIn: g.refreshExpiresIn,
      },
    },
  });
  headers.set('Location', redirectTo);
  return new Response(null, { status: 302, headers });
}

// Google のアクセストークンが切れる少し前に MCP のアクセストークンも切れるようにする
const ttlUntil = (expiresAt) => Math.max(60, Math.floor((expiresAt - Date.now()) / 1000) - 120);

const defaultHandler = {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    try {
      if (pathname === '/authorize' && req.method === 'GET') return await authorizeGet(req, env);
      if (pathname === '/authorize' && req.method === 'POST') return await authorizePost(req, env);
      if (pathname === '/callback' && req.method === 'GET') return await callback(req, env);
      if (pathname === '/') {
        return page(
          SERVER_INFO.title,
          `<p>Google Health の歩数と運動の記録を読むための、自分専用の MCP サーバーです。</p>
<p>claude.ai の「コネクタを追加」に <code>${esc(new URL('/mcp', req.url))}</code> を入れて接続します。</p>`
        );
      }
      return new Response('Not Found', { status: 404 });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const msg = error instanceof AuthorizationError ? error.description : 'このアプリを確認できませんでした。';
        return page('接続できません', `<p>${esc(msg)}</p><p>claude.ai から接続をやり直してください。</p>`, 400);
      }
      if (error instanceof GoogleError) {
        return page('Google との通信に失敗しました', `<p>${esc(error.message)}</p><p>少し時間をおいてから接続し直してください。</p>`, 502);
      }
      throw error;
    }
  },
};

const apiHandler = {
  async fetch(req, env, ctx) {
    if (!ctx.auth?.scope?.includes(MCP_SCOPE)) {
      return new Response('Forbidden', { status: 403 });
    }
    return handleMcpRequest(req, { props: ctx.props, env, fetchImpl: fetch });
  },
};

// resourceMetadata には公開 URL が要るので、最初のリクエストで作る。
// PUBLIC_URL (例 https://google-health-mcp.<account>.workers.dev) が無ければ、リクエストの origin を使う。
function makeProvider(origin) {
  return new OAuthProvider({
  apiRoute: '/mcp',
  resourceMetadata: {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    resource_name: SERVER_INFO.title,
  },
  apiHandler,
  defaultHandler,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/token',
  clientRegistrationEndpoint: '/register',
  scopesSupported: [MCP_SCOPE],
  requiredScopes: [MCP_SCOPE],
  // MCP のリフレッシュトークンは、使われている間は 30 日ずつ延びる (Google 側が失効すればそこで終わる)
  refreshTokenTTL: 30 * 86400,
  refreshTokenIdleTTL: 30 * 86400,
  tokenExchangeCallback: async ({ grantType, props, env }) => {
    const g = props?.google;
    if (!g) return;
    if (grantType === 'authorization_code') {
      return {
        accessTokenTTL: ttlUntil(g.expiresAt),
        ...(g.refreshExpiresIn && g.refreshExpiresIn >= 60 ? { refreshTokenTTL: g.refreshExpiresIn } : {}),
      };
    }
    if (grantType === 'refresh_token') {
      let t;
      try {
        t = await refreshAccessToken({
          refreshToken: g.refreshToken,
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
        });
      } catch (e) {
        if (e instanceof GoogleError && e.code === 'invalid_grant') {
          // 取り消された・期限が切れた: この許可ごと無効にし、claude.ai に再接続を求めさせる
          throw new OAuthError('invalid_grant', { description: 'Google のアクセス許可が切れました。接続し直してください' });
        }
        throw new OAuthError('temporarily_unavailable', { description: 'Google に接続できません', statusCode: 503 });
      }
      return {
        newProps: { ...props, google: { ...g, ...t } },
        accessTokenTTL: ttlUntil(t.expiresAt),
        ...(t.refreshExpiresIn && t.refreshExpiresIn >= 60 ? { refreshTokenIdleTTL: t.refreshExpiresIn } : {}),
      };
    }
  },
});
}

const providers = new Map();
export default {
  fetch(req, env, ctx) {
    const origin = String(env.PUBLIC_URL || new URL(req.url).origin).replace(/\/+$/, '');
    let p = providers.get(origin);
    if (!p) providers.set(origin, (p = makeProvider(origin)));
    return p.fetch(req, env, ctx);
  },
};
