// Cloudflare Worker entry (single Worker: Static Assets + relay). Only /ws/*, /health and /debug/* are routed
// here (assets.run_worker_first); everything else is served straight from the static assets for free.
//   GET /ws/:code   WebSocket -> the room's Durable Object, after: Origin check, invalid-code limiter, Gate admission.
//                   Plain GET (the client's failure probe) answers 426 / 404 / 429 / 503 without touching the room.
//   GET /health     JSON: environment, build, matchesToday, cap, busy (also the usage-alert signal).
//   GET /debug/:code/log   loopback development or authorized staging only.
import { type Env, corsHeaders, debugAllowed, environmentOf, hashIp, originAllowed } from './config';
import { Gate, type GateCommand } from './gate';
import type { AdmitRefusal, AdmitResult } from './gate-core';
import { Room } from './room';
import { ROOM_CODE_PART } from '../../src/net/room-code';

export { Gate, Room };

const WS_ROUTE = new RegExp(`^/ws/(${ROOM_CODE_PART})$`);
const DEBUG_ROUTE = new RegExp(`^/debug/(${ROOM_CODE_PART})/log$`);

export async function gateCall<T>(env: Pick<Env, 'GATE'>, cmd: GateCommand): Promise<T> {
  const stub = env.GATE.get(env.GATE.idFromName('gate'));
  const res = await stub.fetch('https://gate/', { method: 'POST', body: JSON.stringify(cmd) });
  if (!res.ok) throw new Error(`gate ${res.status}`);
  return (await res.json()) as T;
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

const busy = (headers: Record<string, string>): Response => json({ error: 'busy' }, 503, { ...headers, 'retry-after': '300' });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(origin, url.host, env);

    const api = url.pathname === '/health' || url.pathname === '/ws' || url.pathname.startsWith('/ws/') || url.pathname.startsWith('/debug/');
    if (api && request.method !== 'GET') return json({ error: 'method not allowed' }, 405, { ...cors, allow: 'GET' });
    if (api && environmentOf(env) !== 'development' && url.protocol !== 'https:')
      return json({ error: 'secure transport required' }, 403);

    if (url.pathname === '/health') {
      try {
        const s = await gateCall<{ matchesToday: number; cap: number; busy: boolean; rooms: number }>(env, { op: 'stats' });
        return json({ ok: true, environment: environmentOf(env), build: env.BUILD_SHA ?? 'dev', ...s }, 200, cors);
      } catch {
        return json({ ok: false, environment: environmentOf(env), build: env.BUILD_SHA ?? 'dev', error: 'gate unavailable' }, 503, cors);
      }
    }

    const dbg = DEBUG_ROUTE.exec(url.pathname);
    if (dbg || url.pathname.startsWith('/debug/')) {
      if (!dbg || !debugAllowed(request, env)) return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } });
      // Only the Worker can reach this binding. Never forward the operator credential.
      const res = await env.ROOM.get(env.ROOM.idFromName(dbg[1]!)).fetch(new Request(request.url, {
        headers: { 'x-arena-debug': '1' },
      }));
      return new Response(res.body, { status: res.status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...cors } });
    }

    if (url.pathname === '/ws' || url.pathname.startsWith('/ws/')) return handleWs(request, url, origin, cors, env);

    // Not ours: static assets (reached only if run_worker_first is broader than expected) or 404.
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('not found', { status: 404 });
  },
};

async function handleWs(request: Request, url: URL, origin: string | null, cors: Record<string, string>, env: Env): Promise<Response> {
  const upgrade = request.headers.get('Upgrade');
  if (upgrade !== null && upgrade.toLowerCase() !== 'websocket') return json({ error: 'bad upgrade' }, 400);
  const isUpgrade = upgrade !== null;
  if ((isUpgrade || origin !== null) && !originAllowed(origin, url.host, env)) return json({ error: 'forbidden origin' }, 403);
  const ip = await hashIp(request.headers.get('CF-Connecting-IP') ?? 'local');
  const m = WS_ROUTE.exec(url.pathname);

  if (!m) {
    // Invalid room code: cheap to reject, but a scanner hammering codes gets refused outright.
    try {
      const r = await gateCall<{ allowed: boolean }>(env, { op: 'badCode', ip });
      if (!r.allowed) return json({ error: 'too many invalid room codes' }, 429, { ...cors, 'retry-after': '600' });
    } catch {
      /* gate unavailable: still answer 404 */
    }
    return new Response('bad room code', { status: 404, headers: cors });
  }
  const code = m[1]!;

  if (!isUpgrade) {
    // The client's "why did the socket fail?" probe. Same answers a real attempt would get, without touching the room.
    try {
      const r = await gateCall<{ result: 'ok' | AdmitRefusal }>(env, { op: 'peek', ip, room: code });
      if (r.result === 'busy' || r.result === 'rooms') return busy(cors);
      if (r.result !== 'ok') return json({ error: 'too many requests' }, 429, cors);
    } catch {
      return busy(cors);
    }
    return new Response('expected websocket', { status: 426, headers: cors });
  }

  const connId = crypto.randomUUID();
  let admit: AdmitResult;
  try {
    admit = await gateCall<AdmitResult>(env, { op: 'admit', ip, room: code, connId });
  } catch {
    return busy({}); // the Gate itself is over its free limits: fail closed
  }
  if (!admit.ok) {
    console.log(JSON.stringify({ type: 'refused', reason: admit.reason })); // no player data
    return admit.reason === 'busy' || admit.reason === 'rooms' ? busy({}) : json({ error: admit.reason }, admit.status, { 'retry-after': '60' });
  }
  const headers = { Upgrade: 'websocket', 'x-arena-conn': connId, 'x-arena-busy': admit.busy ? '1' : '0' };
  try {
    const room = env.ROOM.get(env.ROOM.idFromName(code));
    const response = await room.fetch(new Request(url.origin + url.pathname, { headers }));
    if (response.status === 101) return response;
  } catch {
    // A failed handoff has no socket close event to release the admission.
  }
  await gateCall(env, { op: 'release', connId }).catch(() => undefined); // Lease expiry covers Gate failure.
  return busy({});
}
