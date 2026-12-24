import test from 'node:test';
import assert from 'node:assert/strict';
import { dateRange, mapExercise, dailySteps, listExercises, decodeJwtPayload, googleAuthorizeUrl } from '../src/google.js';
import { handleMcpRequest, TOOLS } from '../src/mcp.js';

// Google Health API の代わりに決まった答えを返す fetch
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [match, reply] of routes) {
      if (String(url).includes(match)) {
        const r = typeof reply === 'function' ? reply(String(url), init) : reply;
        return new Response(JSON.stringify(r.body ?? r), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return new Response('{}', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

const exerciseDp = {
  name: 'users/me/dataTypes/exercise/dataPoints/abc-123',
  dataSource: { recordingMethod: 'ACTIVELY_MEASURED' },
  exercise: {
    exerciseType: 'RUNNING',
    displayName: 'ランニング',
    activeDuration: '1830s',
    interval: {
      startTime: '2026-12-20T22:00:00Z',
      endTime: '2026-12-20T22:32:00Z',
      startUtcOffset: '32400s',
      civilStartTime: { date: { year: 2026, month: 12, day: 21 }, time: { hours: 7 } },
    },
    metricsSummary: {
      distanceMillimeters: 5123456,
      caloriesKcal: 321.4,
      averageHeartRateBeatsPerMinute: '148',
      steps: '5200',
      activeZoneMinutes: '25',
    },
  },
};

test('dateRange は両端を含め、90 日を超える期間や逆順を断る', () => {
  const r = dateRange('2026-12-01', '2026-12-07');
  assert.equal(r.days, 7);
  assert.equal(r.endExclusive.toISOString().slice(0, 10), '2026-12-08');
  assert.throws(() => dateRange('2026-12-07', '2026-12-01'), RangeError);
  assert.throws(() => dateRange('2026-01-01', '2026-12-31'), RangeError);
  assert.throws(() => dateRange('2026-02-30', '2026-03-01'), RangeError);
  assert.throws(() => dateRange('20261201', '2026-12-02'), RangeError);
});

test('mapExercise は単位をそろえ、端末の暦日を使う', () => {
  const e = mapExercise(exerciseDp);
  assert.deepEqual(e, {
    id: 'abc-123',
    type: 'RUNNING',
    name: 'ランニング',
    date: '2026-12-21', // UTC では 20 日だが、端末の現地時刻では 21 日
    start: '2026-12-20T22:00:00Z',
    end: '2026-12-20T22:32:00Z',
    utc_offset: '32400s',
    duration_min: 30.5,
    distance_km: 5.12,
    calories_kcal: 321,
    avg_heart_rate_bpm: 148,
    steps: 5200,
    active_zone_minutes: 25,
    source: 'ACTIVELY_MEASURED',
  });
});

test('mapExercise は activeDuration が無ければ開始・終了から時間を出す', () => {
  const dp = structuredClone(exerciseDp);
  delete dp.exercise.activeDuration;
  delete dp.exercise.metricsSummary.distanceMillimeters;
  const e = mapExercise(dp);
  assert.equal(e.duration_min, 32);
  assert.equal(e.distance_km, null);
});

test('dailySteps は dailyRollUp を正しい形で呼ぶ', async () => {
  const f = fakeFetch([
    [
      ':dailyRollUp',
      {
        rollupDataPoints: [
          { civilStartTime: { date: { year: 2026, month: 12, day: 2 } }, steps: { countSum: '8000' } },
          { civilStartTime: { date: { year: 2026, month: 12, day: 1 } }, steps: { countSum: '12345' } },
        ],
      },
    ],
  ]);
  const days = await dailySteps({ accessToken: 'AT', startDate: '2026-12-01', endDate: '2026-12-02' }, f);
  assert.deepEqual(days, [
    { date: '2026-12-01', steps: 12345 },
    { date: '2026-12-02', steps: 8000 },
  ]);
  const c = f.calls[0];
  assert.equal(c.url, 'https://health.googleapis.com/v4/users/me/dataTypes/steps/dataPoints:dailyRollUp');
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers.Authorization, 'Bearer AT');
  assert.deepEqual(JSON.parse(c.init.body), {
    range: { start: { date: { year: 2026, month: 12, day: 1 } }, end: { date: { year: 2026, month: 12, day: 3 } } },
    windowSizeDays: 1,
    pageSize: 90,
  });
});

test('listExercises は civil_start_time で絞り込み、ページをたどる', async () => {
  let n = 0;
  const f = fakeFetch([
    ['/exercise/dataPoints?', () => (n++ === 0 ? { dataPoints: [exerciseDp], nextPageToken: 'p2' } : { dataPoints: [exerciseDp] })],
  ]);
  const list = await listExercises({ accessToken: 'AT', startDate: '2026-12-20', endDate: '2026-12-21' }, f);
  assert.equal(list.length, 2);
  const u1 = new URL(f.calls[0].url);
  assert.equal(
    u1.searchParams.get('filter'),
    'exercise.interval.civil_start_time >= "2026-12-20" AND exercise.interval.civil_start_time < "2026-12-22"'
  );
  assert.equal(u1.searchParams.get('pageSize'), '25');
  assert.equal(new URL(f.calls[1].url).searchParams.get('pageToken'), 'p2');
});

const props = { email: 'me@example.com', google: { accessToken: 'AT', refreshToken: 'RT', expiresAt: Date.now() + 3600e3 } };
const env = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' };
const rpc = (body) => new Request('https://x/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('MCP: initialize, tools/list, 通知', async () => {
  const ctx = { props, env, fetchImpl: fakeFetch([]) };
  let r = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }), ctx);
  let j = await r.json();
  assert.equal(j.result.protocolVersion, '2025-06-18');
  assert.ok(j.result.capabilities.tools);

  r = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } }), ctx);
  assert.equal((await r.json()).result.protocolVersion, '2025-11-25');

  r = await handleMcpRequest(rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), ctx);
  assert.equal(r.status, 202);

  r = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), ctx);
  j = await r.json();
  assert.deepEqual(j.result.tools.map((t) => t.name), ['get_daily_steps', 'list_exercises', 'get_activity']);
  assert.equal(TOOLS.length, 3);

  r = await handleMcpRequest(rpc({ jsonrpc: '2.0', id: 3, method: 'nope' }), ctx);
  assert.equal((await r.json()).error.code, -32601);

  r = await handleMcpRequest(new Request('https://x/mcp', { method: 'GET' }), ctx);
  assert.equal(r.status, 405);
});

test('MCP: get_activity は歩数と運動をまとめて返す', async () => {
  const f = fakeFetch([
    [':dailyRollUp', { rollupDataPoints: [{ civilStartTime: { date: { year: 2026, month: 12, day: 21 } }, steps: { countSum: '9000' } }] }],
    ['/exercise/dataPoints?', { dataPoints: [exerciseDp] }],
  ]);
  const r = await handleMcpRequest(
    rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_activity', arguments: { start_date: '2026-12-21' } } }),
    { props, env, fetchImpl: f }
  );
  const j = await r.json();
  const sc = j.result.structuredContent;
  assert.equal(sc.start_date, '2026-12-21');
  assert.equal(sc.end_date, '2026-12-21');
  assert.deepEqual(sc.days, [{ date: '2026-12-21', steps: 9000 }]);
  assert.equal(sc.exercises[0].type, 'RUNNING');
  assert.deepEqual(JSON.parse(j.result.content[0].text), sc);
});

test('MCP: 入力の誤りと Google のエラーはツールのエラーとして返す', async () => {
  let r = await handleMcpRequest(
    rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_daily_steps', arguments: { start_date: 'bad' } } }),
    { props, env, fetchImpl: fakeFetch([]) }
  );
  let j = await r.json();
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /YYYY-MM-DD/);

  const f = fakeFetch([[':dailyRollUp', { status: 403, body: { error: { status: 'PERMISSION_DENIED', message: 'no profile' } } }]]);
  r = await handleMcpRequest(
    rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_daily_steps', arguments: { start_date: '2026-12-21' } } }),
    { props, env, fetchImpl: f }
  );
  j = await r.json();
  assert.equal(j.result.isError, true);
  assert.match(j.result.content[0].text, /PERMISSION_DENIED/);
});

test('MCP: Google のアクセストークンが切れていたら取り直して使う', async () => {
  const f = fakeFetch([
    ['oauth2.googleapis.com/token', { access_token: 'NEW', expires_in: 3599 }],
    [':dailyRollUp', { rollupDataPoints: [] }],
  ]);
  const old = { ...props, google: { ...props.google, expiresAt: Date.now() - 1000 } };
  await handleMcpRequest(
    rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_daily_steps', arguments: { start_date: '2026-12-21' } } }),
    { props: old, env, fetchImpl: f }
  );
  assert.match(f.calls[0].init.body, /grant_type=refresh_token/);
  assert.equal(f.calls[1].init.headers.Authorization, 'Bearer NEW');
});

test('googleAuthorizeUrl はオフライン・PKCE・必要な権限を付ける', () => {
  const u = new URL(googleAuthorizeUrl({ clientId: 'cid', redirectUri: 'https://w/callback', state: 'st', codeChallenge: 'cc' }));
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.match(u.searchParams.get('scope'), /googlehealth\.activity_and_fitness\.readonly/);
});

test('decodeJwtPayload は base64url を読める', () => {
  const payload = Buffer.from(JSON.stringify({ email: 'Me@Example.com', email_verified: true })).toString('base64url');
  assert.deepEqual(decodeJwtPayload(`h.${payload}.s`), { email: 'Me@Example.com', email_verified: true });
});
