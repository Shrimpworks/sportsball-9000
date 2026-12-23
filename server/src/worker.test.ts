import { describe, expect, it } from 'vitest';
import type { Env } from './config';
import { fakeGateNamespace, fakeRoomNamespace } from './test-env';
import worker from './worker';

const HOST = 'sportsball.example.org';
const GOOD = `https://${HOST}`;

function world(vars: Partial<Env> = {}) {
  const base: Partial<Env> = { ENVIRONMENT: 'production', ...vars };
  const gate = fakeGateNamespace(base);
  const room = fakeRoomNamespace();
  const env = { ...base, GATE: gate.ns, ROOM: room.ns } as Env;
  const ws = (path: string, init: { origin?: string | null; ip?: string; host?: string } = {}) => {
    const headers: Record<string, string> = { Upgrade: 'websocket', 'CF-Connecting-IP': init.ip ?? '198.51.100.7' };
    if (init.origin !== null) headers.Origin = init.origin ?? GOOD;
    return worker.fetch(new Request(`https://${init.host ?? HOST}${path}`, { headers }), env);
  };
  const get = (path: string, headers: Record<string, string> = {}) => worker.fetch(new Request(`https://${HOST}${path}`, { headers: { 'CF-Connecting-IP': '198.51.100.7', ...headers } }), env);
  return { env, gate, room, ws, get };
}

describe('WebSocket origin check', () => {
  it('rejects a wrong Origin, a missing Origin and http:// with 403, never reaching the room', async () => {
    const w = world();
    for (const origin of ['https://evil.example', `http://${HOST}`, 'http://localhost:5173', null]) {
      const r = await w.ws('/ws/ABCDE', { origin });
      expect(r.status, String(origin)).toBe(403);
    }
    expect(w.room.forwarded).toHaveLength(0);
    expect(w.gate.calls.filter((c) => c.includes('"admit"'))).toHaveLength(0); // rejected before any Gate call
  });
  it('accepts https://<Host> and forwards to the room with server-set headers (client cannot forge them)', async () => {
    const w = world();
    const req = new Request(`https://${HOST}/ws/ABCDE`, { headers: { Upgrade: 'websocket', Origin: GOOD, 'CF-Connecting-IP': '198.51.100.7', 'x-arena-conn': 'forged', 'x-arena-busy': '1' } });
    const r = await worker.fetch(req, w.env);
    expect(r.status).toBe(101);
    const f = w.room.forwarded[0]!;
    expect(f.room).toBe('ABCDE');
    expect(f.headers.get('x-arena-conn')).not.toBe('forged');
    expect(f.headers.get('x-arena-busy')).toBe('0');
    expect(f.headers.has('x-arena-ip')).toBe(false);
  });
  it('development allows localhost origins; staging does not', async () => {
    expect((await world({ ENVIRONMENT: 'development' }).ws('/ws/ABCDE', { origin: 'http://127.0.0.1:4173', host: '127.0.0.1:8787' })).status).toBe(101);
    expect((await world({ ENVIRONMENT: 'staging' }).ws('/ws/ABCDE', { origin: 'http://127.0.0.1:4173' })).status).toBe(403);
  });
});

describe('plain responses', () => {
  it('no wildcard CORS anywhere; an allowed origin is echoed (same-origin probe keeps working)', async () => {
    const w = world();
    for (const path of ['/health', '/ws/ABCDE', '/ws/TEST1', '/debug/ABCDE/log']) {
      const r = await w.get(path, { Origin: GOOD });
      expect(r.headers.get('access-control-allow-origin'), path).not.toBe('*');
    }
    expect((await w.get('/ws/ABCDE', { Origin: GOOD })).headers.get('access-control-allow-origin')).toBe(GOOD);
    expect((await w.get('/ws/ABCDE', { Origin: 'https://evil.example' })).headers.get('access-control-allow-origin')).toBeNull();
  });
  it('the diagnostics probe: 426 for a valid code, 404 for an invalid one', async () => {
    const w = world();
    expect((await w.get('/ws/ABCDE')).status).toBe(426);
    expect((await w.get('/ws/TEST1')).status).toBe(404);
    expect((await w.get('/ws/ABCDE')).status).toBe(426);
    expect(w.room.forwarded).toHaveLength(0); // never touches a room
  });
});

describe('room-code guessing', () => {
  it('invalid codes are 404 until one address hammers them, then 429; other addresses unaffected', async () => {
    const w = world({ BAD_CODE_LIMIT: '4' });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await w.ws(`/ws/BAD${i}0`, { ip: '203.0.113.50' })).status);
    expect(statuses).toEqual([404, 404, 404, 429, 429, 429]);
    expect((await w.ws('/ws/ABCDE', { ip: '203.0.113.50' })).status).toBe(429); // even a valid code from the scanner
    expect((await w.ws('/ws/ABCDE', { ip: '203.0.113.51' })).status).toBe(101);
  });
});

describe('/debug', () => {
  it('requires an explicit staging credential and never enables production or unknown environments', async () => {
    const path = '/debug/ABCDE/log';
    const key = 'a'.repeat(40);
    const auth = { Authorization: 'Bearer ' + key };
    const cfg = { DEBUG_ENDPOINT: '1', DEBUG_TOKEN: key };
    for (const ENVIRONMENT of ['production', 'unknown', undefined]) {
      expect((await world({ ENVIRONMENT, ...cfg }).get(path, auth)).status).toBe(404);
    }
    const w = world({ ENVIRONMENT: 'staging', ...cfg });
    expect((await world({ ENVIRONMENT: 'staging', DEBUG_ENDPOINT: '1' }).get(path, auth)).status).toBe(404);
    expect((await w.get(path)).status).toBe(404);
    expect((await w.get(path, { Authorization: 'Bearer wrong' })).status).toBe(404);
    expect((await w.get(path + '?key=unused', auth)).status).toBe(404);
    expect((await w.get(path, { ...auth, Origin: 'https://other.test' })).status).toBe(404);
    expect(w.room.forwarded).toEqual([]);
    expect((await w.get(path, auth)).status).toBe(200);
    expect(w.room.forwarded[0]!.headers.has('authorization')).toBe(false);
    const local = world({ ENVIRONMENT: 'development', DEBUG_ENDPOINT: '1' });
    expect((await worker.fetch(new Request('http://localhost:8787' + path), local.env)).status).toBe(200);
    expect((await local.get(path)).status).toBe(404);
  });
});

describe('/health', () => {
  it('JSON with environment, build, matchesToday, cap and busy', async () => {
    const w = world({ ENVIRONMENT: 'staging', BUILD_SHA: 'abc1234', MATCH_CAP_PER_DAY: '150' });
    const r = await w.get('/health');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('application/json');
    expect(await r.json()).toEqual({ ok: true, environment: 'staging', build: 'abc1234', matchesToday: 0, cap: 150, busy: false, rooms: 0, connections: 0 });
  });
});

describe('abuse limits at the edge', () => {
  it('too many connections from one address -> 429', async () => {
    const w = world({ MAX_CONNECTIONS_PER_IP: '2' });
    expect((await w.ws('/ws/ABCDE')).status).toBe(101);
    expect((await w.ws('/ws/ABCDE')).status).toBe(101);
    const r = await w.ws('/ws/ABCDE');
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: 'ip-connections' });
  });
  it('too many rooms from one address -> 429; too many rooms overall -> 503', async () => {
    const w = world({ MAX_LIVE_ROOMS_PER_IP: '2', MAX_ROOMS: '3', MAX_CONNECTIONS_PER_IP: '50' });
    expect((await w.ws('/ws/AAAA2')).status).toBe(101);
    expect((await w.ws('/ws/AAAA3')).status).toBe(101);
    expect((await w.ws('/ws/AAAA4')).status).toBe(429);
    expect((await w.ws('/ws/AAAA4', { ip: '203.0.113.1' })).status).toBe(101);
    expect((await w.ws('/ws/AAAA5', { ip: '203.0.113.2' })).status).toBe(503);
  });
  it('the daily match cap refuses new rooms with 503 {"error":"busy"} (also for the probe), joining a live room still works', async () => {
    const w = world({ MATCH_CAP_PER_DAY: '1', MAX_CONNECTIONS_PER_IP: '50' });
    expect((await w.ws('/ws/AAAA2')).status).toBe(101);
    // a match starts in AAAA2: the room tells the Gate
    const stub = w.env.GATE.get(w.env.GATE.idFromName('gate'));
    await stub.fetch('https://gate/', { method: 'POST', body: JSON.stringify({ op: 'matchStarted' }) });
    const busy = await w.ws('/ws/AAAA3', { ip: '203.0.113.9' });
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ error: 'busy' });
    expect(busy.headers.get('retry-after')).toBeTruthy();
    expect((await w.get('/ws/AAAA3')).status).toBe(503); // the client probe maps this to the friendly "servers busy" screen
    expect((await w.ws('/ws/AAAA2', { ip: '203.0.113.10' })).status).toBe(101); // the opponent joining
    expect(await (await w.get('/health')).json()).toMatchObject({ matchesToday: 1, cap: 1, busy: true });
  });
  it('fails closed (503 busy) when the Gate itself errors', async () => {
    const w = world();
    const broken = { idFromName: () => 'gate', get: () => ({ fetch: async () => new Response('boom', { status: 500 }) }) } as unknown as DurableObjectNamespace;
    const env = { ...w.env, GATE: broken } as Env;
    const r = await worker.fetch(new Request(`https://${HOST}/ws/ABCDE`, { headers: { Upgrade: 'websocket', Origin: GOOD } }), env);
    expect(r.status).toBe(503);
  });
});

describe('public request boundary', () => {
  it('refuses unsupported methods and disallowed origins before Gate or Room access', async () => {
    const w = world();
    for (const path of ['/health', '/ws/ABCDE', '/debug/ABCDE/log']) {
      const r = await worker.fetch(new Request(GOOD + path, { method: 'POST' }), w.env);
      expect(r.status).toBe(405);
    }
    expect((await w.get('/ws/ABCDE', { Origin: 'https://other.test' })).status).toBe(403);
    expect((await w.ws('/ws/XXXXX0', { origin: 'https://other.test' })).status).toBe(403);
    expect((await w.get('/ws/ABCDE', { Upgrade: 'other' })).status).toBe(400);
    expect(w.gate.calls).toEqual([]);
    expect(w.room.forwarded).toEqual([]);
  });

  it('does not pass credentials, query data or arbitrary headers to a room', async () => {
    const w = world();
    await w.get('/ws/ABCDE?unused=yes', { Origin: GOOD, Upgrade: 'websocket', Cookie: 'test', Authorization: 'test', 'x-other': 'test' });
    const req = w.room.forwarded[0]!;
    expect(new URL(req.url).search).toBe('');
    for (const name of ['cookie', 'authorization', 'x-other']) expect(req.headers.has(name)).toBe(false);
  });

  it('cleans up the exact admission on a failed Room handoff', async () => {
    const w = world();
    w.env.ROOM = { idFromName: () => 'ABCDE', get: () => ({ fetch: async () => { throw new Error('transport'); } }) } as unknown as DurableObjectNamespace;
    expect((await w.ws('/ws/ABCDE')).status).toBe(503);
    expect(await (await w.get('/health')).json()).toMatchObject({ rooms: 0, connections: 0 });
  });
});

it('reports room capacity consistently to the client failure probe', async () => {
  const w = world({ MAX_CONNECTIONS_PER_IP: '10' });
  for (let i = 0; i < 6; i++) expect((await w.ws('/ws/ABCDE')).status).toBe(101);
  expect((await w.ws('/ws/ABCDE')).status).toBe(429);
  expect((await w.get('/ws/ABCDE')).status).toBe(429);
  expect((await w.get('/ws/FGHJK')).status).toBe(426);
  expect(w.room.forwarded).toHaveLength(6);
});
