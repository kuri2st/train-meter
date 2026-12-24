// 最小限の MCP サーバー (Streamable HTTP, ステートレス, JSON で応答)。
// 扱うメソッドは initialize / ping / tools/list / tools/call と通知だけ。

import { dailySteps, listExercises, refreshAccessToken, GoogleError, MAX_DAYS } from './google.js';

export const SERVER_INFO = { name: 'google-health-mcp', title: 'Google Health (歩数・運動)', version: '0.1.0' };
// 新しい順。クライアントが求めた版を扱えればそれを、扱えなければ一番新しい版を返す。
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const dateProp = (d) => ({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: d });
const rangeSchema = {
  type: 'object',
  properties: {
    start_date: dateProp('開始日 (YYYY-MM-DD, この日を含む)。端末のタイムゾーンでの暦日'),
    end_date: dateProp(`終了日 (YYYY-MM-DD, この日を含む)。省略すると start_date と同じ日。期間は ${MAX_DAYS} 日以内`),
  },
  required: ['start_date'],
  additionalProperties: false,
};
const ro = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const stepItem = {
  type: 'object',
  properties: { date: { type: 'string' }, steps: { type: 'number' } },
  required: ['date', 'steps'],
};
const exerciseItem = {
  type: 'object',
  properties: {
    id: { type: ['string', 'null'] },
    type: { type: 'string', description: 'Google Health の exerciseType (RUNNING, WALKING など)' },
    name: { type: 'string' },
    date: { type: ['string', 'null'] },
    start: { type: ['string', 'null'] },
    end: { type: ['string', 'null'] },
    utc_offset: { type: ['string', 'null'] },
    duration_min: { type: ['number', 'null'] },
    distance_km: { type: ['number', 'null'] },
    calories_kcal: { type: ['number', 'null'] },
    avg_heart_rate_bpm: { type: ['number', 'null'] },
    steps: { type: ['number', 'null'] },
    active_zone_minutes: { type: ['number', 'null'] },
    source: { type: ['string', 'null'] },
  },
  required: ['type', 'name'],
};

export const TOOLS = [
  {
    name: 'get_daily_steps',
    title: '1日ごとの歩数',
    description: 'Google Health (Fitbit / Pixel Watch など) の 1 日ごとの歩数を返します。',
    inputSchema: rangeSchema,
    outputSchema: {
      type: 'object',
      properties: { start_date: { type: 'string' }, end_date: { type: 'string' }, days: { type: 'array', items: stepItem } },
      required: ['days'],
    },
    annotations: ro,
  },
  {
    name: 'list_exercises',
    title: '運動の記録',
    description:
      'Google Health の運動の記録 (ランニング、ウォーキング、筋トレなど) を、開始日が期間内のものについて返します。距離は km、時間は分 (休止を除く)。',
    inputSchema: rangeSchema,
    outputSchema: {
      type: 'object',
      properties: {
        start_date: { type: 'string' },
        end_date: { type: 'string' },
        exercises: { type: 'array', items: exerciseItem },
      },
      required: ['exercises'],
    },
    annotations: ro,
  },
  {
    name: 'get_activity',
    title: '歩数と運動の記録',
    description: '期間内の 1 日ごとの歩数と運動の記録をまとめて返します。トレーニング帳の取り込みに使います。',
    inputSchema: rangeSchema,
    outputSchema: {
      type: 'object',
      properties: {
        start_date: { type: 'string' },
        end_date: { type: 'string' },
        days: { type: 'array', items: stepItem },
        exercises: { type: 'array', items: exerciseItem },
      },
      required: ['days', 'exercises'],
    },
    annotations: ro,
  },
];

const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

const toolText = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], structuredContent: obj });
const toolError = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

// アクセストークンは MCP 側のトークンと同じ寿命にしてあるので、普通は期限切れにならない。
// 万一切れていたら、その場で取り直す (保存はしない)。
async function googleToken(props, env, fetchImpl) {
  const g = props?.google;
  if (!g?.accessToken) throw new GoogleError('Google の認証情報がありません。コネクタを接続し直してください', { status: 401 });
  if (g.expiresAt && g.expiresAt - Date.now() > 60_000) return g.accessToken;
  if (!g.refreshToken) return g.accessToken;
  const t = await refreshAccessToken(
    { refreshToken: g.refreshToken, clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET },
    fetchImpl
  );
  return t.accessToken;
}

async function callTool(name, args, { props, env, fetchImpl }) {
  const a = args || {};
  const startDate = a.start_date;
  const endDate = a.end_date || a.start_date;
  const accessToken = await googleToken(props, env, fetchImpl);
  const base = { start_date: startDate, end_date: endDate };
  if (name === 'get_daily_steps') {
    return toolText({ ...base, days: await dailySteps({ accessToken, startDate, endDate }, fetchImpl) });
  }
  if (name === 'list_exercises') {
    return toolText({ ...base, exercises: await listExercises({ accessToken, startDate, endDate }, fetchImpl) });
  }
  if (name === 'get_activity') {
    const [days, exercises] = await Promise.all([
      dailySteps({ accessToken, startDate, endDate }, fetchImpl),
      listExercises({ accessToken, startDate, endDate }, fetchImpl),
    ]);
    return toolText({ ...base, days, exercises });
  }
  return null;
}

async function handleMessage(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id, -32600, 'Invalid Request');
  }
  const isNotification = !('id' in msg);
  if (isNotification) return null; // notifications/initialized など。応答しない

  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Google Health の歩数と運動の記録を読むだけのサーバーです。日付は YYYY-MM-DD、期間は 90 日以内で指定してください。',
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params.name;
      if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `Unknown tool: ${name}`);
      try {
        return rpcResult(id, await callTool(name, params.arguments, ctx));
      } catch (e) {
        if (e instanceof RangeError) return rpcResult(id, toolError(e.message));
        if (e instanceof GoogleError) {
          const hint =
            e.status === 401 || e.code === 'invalid_grant'
              ? ' claude.ai のコネクタ設定から接続し直してください。'
              : e.status === 403
                ? ' Google Health アプリへのサインインと Fitbit アカウントの移行、テストユーザーの登録を確認してください。'
                : e.retryable
                  ? ' 少し時間をおいてから試してください。'
                  : '';
          return rpcResult(id, toolError(e.message + hint));
        }
        throw e;
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// /mcp への HTTP リクエストを処理する。ctx = { props, env, fetchImpl }
export async function handleMcpRequest(request, ctx) {
  if (request.method === 'GET') {
    // サーバーから送る SSE の流れは使わない
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST, DELETE' } });
  }
  if (request.method === 'DELETE') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, 'Parse error'), { status: 400 });
  }
  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  const out = [];
  for (const m of msgs) {
    try {
      const r = await handleMessage(m, ctx);
      if (r) out.push(r);
    } catch (e) {
      console.error('mcp error', e);
      out.push(rpcError(m?.id, -32603, 'Internal error'));
    }
  }
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(batch ? out : out[0]);
}
