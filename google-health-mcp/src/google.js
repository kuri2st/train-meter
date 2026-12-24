// Google OAuth 2.0 と Google Health API (v4) を呼ぶ部分。
// API の形は https://health.googleapis.com/$discovery/rest?version=v4 に合わせている。

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const HEALTH_API = 'https://health.googleapis.com/v4';

// 歩数と運動の読み取りに要るのは activity_and_fitness.readonly だけ。
// openid と email は、許可したアカウントかどうかを確かめるために使う。
export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
];

export class GoogleError extends Error {
  constructor(message, { status = 0, code = '', retryable = false } = {}) {
    super(message);
    this.name = 'GoogleError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function googleAuthorizeUrl({ clientId, redirectUri, state, codeChallenge }) {
  const u = new URL(GOOGLE_AUTH_URL);
  u.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline', // リフレッシュトークンを受け取る
    prompt: 'consent', // 再接続のたびにリフレッシュトークンを出し直してもらう
    include_granted_scopes: 'true',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

export async function s256(verifier) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(hash));
}

function base64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function tokenRequest(params, fetchImpl = fetch) {
  const res = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new GoogleError(`Google token endpoint: ${body.error || res.status} ${body.error_description || ''}`.trim(), {
      status: res.status,
      code: body.error || '',
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  return body;
}

// 認可コードをトークンに替える。id_token から email も取り出す。
export async function exchangeCode({ code, verifier, clientId, clientSecret, redirectUri }, fetchImpl) {
  const t = await tokenRequest(
    {
      code,
      code_verifier: verifier,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    },
    fetchImpl
  );
  const claims = t.id_token ? decodeJwtPayload(t.id_token) : {};
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token || null,
    expiresAt: Date.now() + (Number(t.expires_in) || 3600) * 1000,
    refreshExpiresIn: Number(t.refresh_token_expires_in) || null,
    scope: t.scope || '',
    email: String(claims.email || '').toLowerCase(),
    emailVerified: claims.email_verified === true || claims.email_verified === 'true',
    sub: String(claims.sub || ''),
  };
}

export async function refreshAccessToken({ refreshToken, clientId, clientSecret }, fetchImpl) {
  const t = await tokenRequest(
    { refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token' },
    fetchImpl
  );
  return {
    accessToken: t.access_token,
    // Google は通常リフレッシュトークンを出し直さない。出し直したときだけ差し替える
    refreshToken: t.refresh_token || refreshToken,
    expiresAt: Date.now() + (Number(t.expires_in) || 3600) * 1000,
    refreshExpiresIn: Number(t.refresh_token_expires_in) || null,
  };
}

// id_token は Google のトークン窓口から TLS で直接受け取ったものなので、署名の検証は省く
// (OpenID Connect Core 3.1.3.7 の 6)。
export function decodeJwtPayload(jwt) {
  const part = String(jwt).split('.')[1] || '';
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((part.length + 3) % 4);
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
  } catch {
    return {};
  }
}

// ---------- Google Health API ----------

async function healthFetch(path, { accessToken, method = 'GET', body } = {}, fetchImpl = fetch) {
  const res = await fetchImpl(HEALTH_API + path, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = json.error || {};
    throw new GoogleError(`Google Health API: ${e.status || res.status} ${e.message || ''}`.trim(), {
      status: res.status,
      code: e.status || '',
      retryable: res.status === 429 || res.status === 503 || res.status === 504,
    });
  }
  return json;
}

// 'YYYY-MM-DD' を検証して分解する
export function parseDate(s, label) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) throw new RangeError(`${label} は YYYY-MM-DD で指定してください`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new RangeError(`${label} が正しい日付ではありません`);
  }
  return dt;
}

export const ymd = (dt) => dt.toISOString().slice(0, 10);
const addDays = (dt, n) => new Date(dt.getTime() + n * 86400000);
const civil = (dt) => ({ date: { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() } });
const civilToYmd = (c) =>
  c && c.date ? `${c.date.year}-${String(c.date.month).padStart(2, '0')}-${String(c.date.day).padStart(2, '0')}` : null;

export const MAX_DAYS = 90;

// 開始日・終了日 (どちらも含む) を受け取り、[start, endExclusive) を返す
export function dateRange(startDate, endDate) {
  const start = parseDate(startDate, 'start_date');
  const end = parseDate(endDate, 'end_date');
  if (end < start) throw new RangeError('end_date は start_date 以降にしてください');
  const days = Math.round((end - start) / 86400000) + 1;
  if (days > MAX_DAYS) throw new RangeError(`期間は ${MAX_DAYS} 日以内にしてください`);
  return { start, endExclusive: addDays(end, 1), days };
}

// 1 日ごとの歩数 (端末のタイムゾーンでの暦日)。
export async function dailySteps({ accessToken, startDate, endDate }, fetchImpl) {
  const { start, endExclusive } = dateRange(startDate, endDate);
  const out = [];
  let pageToken;
  for (let i = 0; i < 5; i++) {
    const body = { range: { start: civil(start), end: civil(endExclusive) }, windowSizeDays: 1, pageSize: MAX_DAYS };
    if (pageToken) body.pageToken = pageToken;
    const r = await healthFetch(
      '/users/me/dataTypes/steps/dataPoints:dailyRollUp',
      { accessToken, method: 'POST', body },
      fetchImpl
    );
    for (const p of r.rollupDataPoints || []) {
      const date = civilToYmd(p.civilStartTime);
      if (date) out.push({ date, steps: Number(p.steps?.countSum ?? 0) });
    }
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

const durationSec = (s) => {
  const m = /^(-?\d+(?:\.\d+)?)s$/.exec(String(s || ''));
  return m ? Number(m[1]) : null;
};
const round = (v, d) => (v == null || !isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

// Health API の exercise データポイントを、扱いやすい形にそろえる
export function mapExercise(dp) {
  const e = dp.exercise || {};
  const iv = e.interval || {};
  const ms = e.metricsSummary || {};
  const startMs = Date.parse(iv.startTime);
  const endMs = Date.parse(iv.endTime);
  const active = durationSec(e.activeDuration);
  const totalSec = isFinite(startMs) && isFinite(endMs) ? (endMs - startMs) / 1000 : null;
  const sec = active ?? totalSec;
  const num = (v) => (v == null || v === '' ? null : Number(v));
  return {
    id: String(dp.name || '').split('/').pop() || null,
    type: e.exerciseType || 'EXERCISE_TYPE_UNSPECIFIED',
    name: e.displayName || '',
    date: civilToYmd(iv.civilStartTime) || (isFinite(startMs) ? new Date(startMs).toISOString().slice(0, 10) : null),
    start: iv.startTime || null,
    end: iv.endTime || null,
    utc_offset: iv.startUtcOffset || null,
    duration_min: round(sec == null ? null : sec / 60, 1),
    distance_km: round(num(ms.distanceMillimeters) == null ? null : num(ms.distanceMillimeters) / 1e6, 2),
    calories_kcal: round(num(ms.caloriesKcal), 0),
    avg_heart_rate_bpm: round(num(ms.averageHeartRateBeatsPerMinute), 0),
    steps: round(num(ms.steps), 0),
    active_zone_minutes: round(num(ms.activeZoneMinutes), 0),
    source: dp.dataSource?.recordingMethod || null,
  };
}

// 運動の記録 (開始日が期間内のもの)。1 ページ最大 25 件なので、ページを順にたどる。
export async function listExercises({ accessToken, startDate, endDate, maxItems = 200 }, fetchImpl) {
  const { start, endExclusive } = dateRange(startDate, endDate);
  const filter =
    `exercise.interval.civil_start_time >= "${ymd(start)}" AND ` +
    `exercise.interval.civil_start_time < "${ymd(endExclusive)}"`;
  const out = [];
  let pageToken;
  for (let i = 0; i < 20 && out.length < maxItems; i++) {
    const q = new URLSearchParams({ filter, pageSize: '25' });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await healthFetch(`/users/me/dataTypes/exercise/dataPoints?${q}`, { accessToken }, fetchImpl);
    for (const dp of r.dataPoints || []) out.push(mapExercise(dp));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return out.slice(0, maxItems).sort((a, b) => String(a.start).localeCompare(String(b.start)));
}

// Google Health にアカウントがつながっているかを確かめる (つながっていなければ 4xx になる)
export async function getIdentity({ accessToken }, fetchImpl) {
  return healthFetch('/users/me/identity', { accessToken }, fetchImpl);
}
