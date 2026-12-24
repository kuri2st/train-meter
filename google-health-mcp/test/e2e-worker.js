// e2e テスト専用の入口。本物の Worker (src/index.js) をそのまま使い、
// 外向きの fetch のうち Google の窓口あてだけを偽物の答えに差し替える。
import worker from '../src/index.js';

const b64url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const idToken = (claims) => `h.${b64url(JSON.stringify(claims))}.s`;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

const state = { email: 'me@example.com', refreshFails: false, calls: [] };
const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host !== 'oauth2.googleapis.com' && url.host !== 'health.googleapis.com') return realFetch(input, init);
  const body = req.method === 'POST' ? await req.text() : '';
  state.calls.push({ url: url.toString(), body, auth: req.headers.get('Authorization') });

  if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
    const p = new URLSearchParams(body);
    if (p.get('grant_type') === 'authorization_code') {
      if (p.get('code') !== 'google-code' || !p.get('code_verifier')) return json({ error: 'invalid_grant' }, 400);
      return json({
        access_token: 'g-access-1',
        refresh_token: 'g-refresh-1',
        expires_in: 3599,
        scope: 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
        id_token: idToken({ sub: '1234', email: state.email, email_verified: true }),
        _redirect_uri: p.get('redirect_uri'),
      });
    }
    if (p.get('grant_type') === 'refresh_token') {
      if (state.refreshFails) return json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400);
      if (p.get('refresh_token') !== 'g-refresh-1') return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: 'g-access-2', expires_in: 3599 });
    }
  }
  const ok = ['Bearer g-access-1', 'Bearer g-access-2'].includes(req.headers.get('Authorization'));
  if (!ok) return json({ error: { status: 'UNAUTHENTICATED', message: 'bad token' } }, 401);
  if (url.pathname === '/v4/users/me/identity') return json({ healthUserId: '42', legacyUserId: 'ABC123' });
  if (url.pathname.endsWith('/steps/dataPoints:dailyRollUp')) {
    return json({ rollupDataPoints: [{ civilStartTime: { date: { year: 2026, month: 12, day: 21 } }, steps: { countSum: '10432' } }] });
  }
  if (url.pathname.endsWith('/exercise/dataPoints')) {
    return json({
      dataPoints: [
        {
          name: 'users/me/dataTypes/exercise/dataPoints/run-1',
          exercise: {
            exerciseType: 'RUNNING',
            displayName: 'Run',
            activeDuration: '1800s',
            interval: {
              startTime: '2026-12-20T22:00:00Z',
              endTime: '2026-12-20T22:31:00Z',
              civilStartTime: { date: { year: 2026, month: 12, day: 21 } },
            },
            metricsSummary: { distanceMillimeters: 5000000, caloriesKcal: 300 },
          },
        },
      ],
    });
  }
  return json({ error: { status: 'NOT_FOUND', message: url.pathname } }, 404);
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/__fake_google') {
      const o = await req.json();
      if ('email' in o) state.email = o.email;
      if ('refreshFails' in o) state.refreshFails = o.refreshFails;
      if (o.clearCalls) state.calls = [];
      return json(state);
    }
    return worker.fetch(req, env, ctx);
  },
};
