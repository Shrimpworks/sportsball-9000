// The Room Durable Object glue in Node (fake WebSocketPair, fake clock): size/rate guards close the socket,
// the lobby times out, matches are counted and the daily cap refuses a start, long matches are ended.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { send } from '../../src/net/protocol';
import { createMatch } from '../../src/game/match';
import { DEFAULT_DIFFICULTY, PRESETS } from '../../src/game/config';
import type { Env } from './config';
import { Room } from './room';
import { FakeSocket, fakeCtx, fakeGateNamespace, installFakeWebSocketPair } from './test-env';

let servers: FakeSocket[];
beforeEach(() => {
  vi.useFakeTimers();
  servers = installFakeWebSocketPair().servers;
});
afterEach(() => vi.useRealTimers());

function makeRoom(vars: Partial<Env> = {}) {
  const base: Partial<Env> = { ENVIRONMENT: 'production', ...vars };
  const gate = fakeGateNamespace(base);
  const { ctx, flush, storage } = fakeCtx();
  const room = new Room(ctx, { ...base, GATE: gate.ns } as Env);
  let n = 0;
  const connect = async (busy = false) => {
    const r = await room.open(new Request('https://x/ws/ABCDE', { headers: { Upgrade: 'websocket', 'x-arena-conn': `c${++n}`, 'x-arena-busy': busy ? '1' : '0' } }));
    expect('client' in r).toBe(true);
    return servers[servers.length - 1]!;
  };
  const hello = (s: FakeSocket, role: 'host' | 'guest') => s.receive(send({ t: 'hello', simVersion: 'v1', room: 'ABCDE', token: `tok-${role}`, role }));
  const gateOps = () => gate.calls.map((c) => (JSON.parse(c) as { op: string }).op);
  return { room, connect, hello, flush, gateOps, gate, storage };
}

async function pairUp(w: ReturnType<typeof makeRoom>, busy = false) {
  const host = await w.connect(busy);
  w.hello(host, 'host');
  const guest = await w.connect(busy);
  w.hello(guest, 'guest');
  await vi.advanceTimersByTimeAsync(100);
  host.receive(send({ t: 'ready', ready: true }));
  guest.receive(send({ t: 'ready', ready: true }));
  return { host, guest };
}

describe('per-connection guards', () => {
  it('an oversized message closes the socket with 1009 and never reaches the relay', async () => {
    const w = makeRoom();
    const s = await w.connect();
    w.hello(s, 'host');
    expect(s.got('joined')).toHaveLength(1);
    s.receive('x'.repeat(5000));
    expect(s.closed).toEqual({ code: 1009, reason: 'message too large' });
  });

  it('binary frames close the connection without reaching the relay', async () => {
    const w = makeRoom();
    const s = await w.connect();
    s.receive(new ArrayBuffer(10));
    expect(s.closed?.code).toBe(1003);
    expect(s.sent).toHaveLength(0);
  });

  it('flooding messages closes the socket with 1008', async () => {
    const w = makeRoom();
    const s = await w.connect();
    w.hello(s, 'host');
    for (let i = 0; i < 500 && !s.closed; i++) s.receive(send({ t: 'ping', ts: i }));
    expect(s.closed?.code).toBe(1008);
  });

  it('a healthy 65 msgs/s client is not limited', async () => {
    const w = makeRoom();
    const s = await w.connect();
    w.hello(s, 'host');
    for (let i = 0; i < 65 * 10; i++) {
      await vi.advanceTimersByTimeAsync(1000 / 65);
      s.receive(send({ t: 'ping', ts: i }));
    }
    expect(s.closed).toBeNull();
  });
});

describe('lobby timeout and cleanup', () => {
  it('a room nobody starts closes with a friendly "timeout" error and frees its Gate lease', async () => {
    const w = makeRoom({ LOBBY_TIMEOUT_MS: '5000' });
    const s = await w.connect();
    w.hello(s, 'host');
    await vi.advanceTimersByTimeAsync(4000);
    expect(s.closed).toBeNull();
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.got('error').at(-1)).toMatchObject({ code: 'timeout' });
    expect(s.closed).not.toBeNull();
    await w.flush();
    expect(w.gateOps()).toEqual(expect.arrayContaining(['release']));
  });

  it('closing the last socket closes the room and notifies the Gate', async () => {
    const w = makeRoom();
    const s = await w.connect();
    w.hello(s, 'host');
    s.close();
    await w.flush();
    expect(w.gateOps()).toEqual(expect.arrayContaining(['release']));
  });
});

describe('the room AI level default', () => {
  it('a host that sends no level (an older client) gets the shared default, the same as solo and the lobby', async () => {
    const w = makeRoom();
    const host = await w.connect();
    host.receive(send({ t: 'hello', simVersion: 'v1', room: 'ABCDE', token: 'tok-host', role: 'host' })); // no `ai`
    const guest = await w.connect();
    w.hello(guest, 'guest');
    await vi.advanceTimersByTimeAsync(16_000); // nobody readies: the 15 s auto-start
    expect(host.got('start').at(-1)).toMatchObject({ params: { difficulty: { home: DEFAULT_DIFFICULTY, away: DEFAULT_DIFFICULTY } } });
    expect(DEFAULT_DIFFICULTY).toBe('amateur');
  });

  it("a host's pick still wins", async () => {
    const w = makeRoom();
    const host = await w.connect();
    host.receive(send({ t: 'hello', simVersion: 'v1', room: 'ABCDE', token: 'tok-host', role: 'host', ai: 'legend' }));
    const guest = await w.connect();
    w.hello(guest, 'guest');
    await vi.advanceTimersByTimeAsync(16_000);
    expect(host.got('start').at(-1)).toMatchObject({ params: { difficulty: { home: 'legend', away: 'legend' } } });
  });
});

describe('DEV MODE match-scope params on the real Room', () => {
  const run = async (vars: Partial<Env>) => {
    const w = makeRoom(vars);
    const host = await w.connect();
    host.receive(send({ t: 'hello', simVersion: 'v1', room: 'ABCDE', token: 'tok-host', role: 'host', dev: { aiStyle: 'attacking' } }));
    const guest = await w.connect();
    w.hello(guest, 'guest');
    await vi.advanceTimersByTimeAsync(16_000);
    return { host, guest };
  };
  it('staging passes them to both players', async () => {
    const { host, guest } = await run({ ENVIRONMENT: 'staging', DEBUG_ENDPOINT: '1' });
    for (const s of [host, guest]) expect(s.got('start').at(-1)).toMatchObject({ params: { dev: { aiStyle: 'attacking' } } });
  });
  it('production strips them, even with DEBUG_ENDPOINT mis-set', async () => {
    for (const vars of [{ ENVIRONMENT: 'production' }, { ENVIRONMENT: 'production', DEBUG_ENDPOINT: '1' }, { ENVIRONMENT: 'staging', DEBUG_ENDPOINT: '0' }] as Partial<Env>[]) {
      const { host, guest } = await run(vars);
      for (const s of [host, guest]) expect(s.got('start').at(-1)!.params, JSON.stringify(vars)).not.toHaveProperty('dev');
    }
  });
});

describe('matches and the daily cap', () => {
  it('a started match is counted in the Gate', async () => {
    const w = makeRoom();
    const { host, guest } = await pairUp(w);
    await vi.advanceTimersByTimeAsync(3500);
    expect(host.got('start').length).toBeGreaterThan(0); // (the relay repeats `start` until the client answers)
    expect(guest.got('start').length).toBeGreaterThan(0);
    await w.flush();
    expect(w.gateOps().filter((o) => o === 'matchStarted')).toHaveLength(1);
  });

  it('when the cap is reached the start is refused: both players get a friendly "busy" error and are disconnected', async () => {
    const w = makeRoom({ MATCH_CAP_PER_DAY: '0' }); // cap reached: the Gate reports busy
    const { host, guest } = await pairUp(w, true);
    await vi.advanceTimersByTimeAsync(3500);
    for (const s of [host, guest]) {
      expect(s.got('start')).toHaveLength(0);
      expect(s.got('error').at(-1)).toMatchObject({ code: 'busy' });
      expect(s.closed).not.toBeNull();
    }
    await w.flush();
    expect(w.gateOps()).not.toContain('matchStarted');
  });

  it('a match past MAX_MATCH_MS is ended', async () => {
    const w = makeRoom({ MAX_MATCH_MS: '10000' });
    const { host, guest } = await pairUp(w);
    await vi.advanceTimersByTimeAsync(3500);
    expect(host.got('start').length).toBeGreaterThan(0);
    for (const s of [host, guest]) s.sent.length = 0;
    const live = async (ms: number) => {
      for (let t = 0; t < ms; t += 1000) {
        await vi.advanceTimersByTimeAsync(1000);
        host.receive(send({ t: 'ping', ts: t })); // keep the sockets alive (the relay drops a silent seat after 5 s)
        guest.receive(send({ t: 'ping', ts: t }));
      }
    };
    await live(5000); // not yet
    expect(host.got('end')).toHaveLength(0);
    await live(8000);
    expect(host.got('end').at(-1)).toMatchObject({ reason: 'abort' });
  });
});

describe('result screens cannot hold a room open', () => {
  it('a match cut by the time limit (ended) and the room behind it are closed after RESULT_LINGER_MS, even with pinging clients', async () => {
    const w = makeRoom({ MAX_MATCH_MS: '10000', RESULT_LINGER_MS: '5000' });
    const { host, guest } = await pairUp(w);
    await vi.advanceTimersByTimeAsync(3500);
    const live = async (ms: number) => {
      for (let t = 0; t < ms; t += 1000) {
        await vi.advanceTimersByTimeAsync(1000);
        for (const s of [host, guest]) if (!s.closed) s.receive(send({ t: 'ping', ts: t }));
      }
    };
    await live(12_000); // match-limit abort -> phase ended
    expect(host.got('end').at(-1)).toMatchObject({ reason: 'abort' });
    expect(host.closed).toBeNull();
    await live(3000); // lingering, not yet
    expect(host.closed).toBeNull();
    await live(5000);
    expect(host.got('error').at(-1)).toMatchObject({ code: 'timeout' });
    expect(host.closed).not.toBeNull();
    expect(guest.closed).not.toBeNull();
    await w.flush();
    expect(w.gateOps()).toEqual(expect.arrayContaining(['release']));
  });
});

describe('rematch on the real Room', () => {
  /** Paired, started, and finished (both report the same result), with both clients pinging. */
  const finished = async (vars: Partial<Env> = {}) => {
    const w = makeRoom(vars);
    const { host, guest } = await pairUp(w);
    await vi.advanceTimersByTimeAsync(3500);
    expect(host.got('start').length).toBeGreaterThan(0); // repeated until the client sends input
    for (const s of [host, guest]) s.receive(send({ t: 'in', frames: [[0, 0]], ack: 0, tick: 0 }));
    for (const s of [host, guest]) s.receive(send({ t: 'result', tick: 5400, h: 'abcd' }));
    expect(host.got('end').at(-1)).toMatchObject({ reason: 'finished' });
    const live = async (ms: number) => {
      for (let t = 0; t < ms; t += 1000) {
        await vi.advanceTimersByTimeAsync(1000);
        for (const s of [host, guest]) if (!s.closed) s.receive(send({ t: 'ping', ts: t }));
      }
    };
    return { w, host, guest, live };
  };

  it('both accept: the request is relayed, the room counts down at once (cap re-checked) and starts with swapped sides', async () => {
    const { w, host, guest, live } = await finished();
    await w.flush();
    const statsBefore = w.gateOps().filter((o) => o === 'stats').length;
    host.receive(send({ t: 'rematch' }));
    expect(guest.got('rematch').at(-1)).toMatchObject({ want: { home: true, away: false } });
    guest.receive(send({ t: 'rematch' }));
    expect(host.got('lobby').at(-1)).toMatchObject({ phase: 'countdown', you: 'away', seats: { home: { ready: true }, away: { ready: true } } });
    await w.flush();
    expect(w.gateOps().filter((o) => o === 'stats').length).toBe(statsBefore + 1);
    await live(3000);
    expect(host.got('start').at(-1)).toMatchObject({ resume: false, side: 'away' });
    expect(guest.got('start').at(-1)).toMatchObject({ resume: false, side: 'home' });
    await w.flush();
    expect(w.gateOps().filter((o) => o === 'matchStarted')).toHaveLength(2);
  });

  it('one pending request does not keep the room: RESULT_LINGER_MS still closes it', async () => {
    const { host, guest, live } = await finished({ RESULT_LINGER_MS: '5000' });
    host.receive(send({ t: 'rematch' }));
    await live(3000);
    expect(host.closed).toBeNull();
    await live(4000);
    expect(host.got('error').at(-1)).toMatchObject({ code: 'timeout' });
    expect(guest.got('error').at(-1)).toMatchObject({ code: 'timeout' });
    expect(host.closed).not.toBeNull();
  });
});

describe('large messages', () => {
  const big = (t: string, n = 200_000) => `{"v":1,"t":"${t}","tick":60,"state":"${'x'.repeat(n)}"}`;
  const startMatch = async (w: ReturnType<typeof makeRoom>) => {
    const p = await pairUp(w);
    await vi.advanceTimersByTimeAsync(3500);
    return p;
  };

  it.each([0, 60])('only forwards the requested recovery checkpoint (received %i)', async tick => {
    const { host, guest } = await startMatch(makeRoom());
    host.receive(send({ t: 'hash', tick: 60, h: 'aaaa', e: 0 }));
    guest.receive(send({ t: 'hash', tick: 60, h: 'bbbb', e: 0 }));
    const state = JSON.stringify({ ...createMatch(PRESETS[0]!, { seed: 7 }), tick });
    host.receive(send({ t: 'snapshot', tick, state }));
    expect(guest.got('snapshot')).toHaveLength(tick === 0 ? 1 : 0);
    expect(host.closed === null).toBe(tick === 0);
  });

  it('an unsolicited large snapshot closes the sender; nothing is forwarded', async () => {
    const w = makeRoom({ MAX_SNAPSHOT_BYTES: '1000000' });
    const { host, guest } = await startMatch(w);
    guest.sent.length = 0;
    host.receive(big('snapshot'));
    expect(host.closed).toEqual({ code: 1009, reason: 'message too large' });
    expect(guest.got('snapshot')).toHaveLength(0);
  });

  it('a duplicate-key message cannot smuggle an oversize payload past the 4096-byte limit', async () => {
    const w = makeRoom();
    const { host } = await startMatch(w);
    host.receive(`{"v":1,"t":"snapshot","t":"ready","pad":"${'x'.repeat(300_000)}"}`);
    expect(host.closed?.code).toBe(1009);
  });

  it('during an open desync the home seat\'s large snapshot is accepted and forwarded; the away seat\'s is not', async () => {
    const w = makeRoom({ MAX_SNAPSHOT_BYTES: '1000000' });
    const { host, guest } = await startMatch(w);
    // Both players report different hashes for tick 60: the relay opens a desync.
    host.receive(send({ t: 'hash', tick: 60, h: 'aaaa', e: 0 }));
    guest.receive(send({ t: 'hash', tick: 60, h: 'bbbb', e: 0 }));
    expect(host.got('desync')).toHaveLength(1);
    guest.sent.length = 0;
    guest.receive(big('snapshot')); // the away seat may not answer with a large snapshot
    expect(guest.closed?.code).toBe(1009);
    // (the away socket is closed now; the home seat answers)
    const state = JSON.stringify(createMatch(PRESETS[0]!, { seed: 7 }));
    host.receive(send({ t: 'snapshot', tick: 0, state }));
    expect(host.closed).toBeNull();
  });
});

describe('the cleanup alarm respects the per-phase timers', () => {
  it('fires mid-match and in a fresh lobby without closing or aborting anything, and re-arms itself', async () => {
    const w = makeRoom({ LOBBY_TIMEOUT_MS: '5000', MAX_MATCH_MS: '60000', RESULT_LINGER_MS: '5000' });
    const { host, guest } = await pairUp(w);
    expect(w.storage.alarms.length).toBeGreaterThan(0);
    // the alarm firing while the room is still a young lobby (before the countdown ends)
    await w.room.alarm();
    expect(host.closed).toBeNull();
    await vi.advanceTimersByTimeAsync(3500);
    expect(host.got('start').length).toBeGreaterThan(0);
    const alarmsBefore = w.storage.alarms.length;
    const live = async (ms: number) => {
      for (let t = 0; t < ms; t += 1000) {
        await vi.advanceTimersByTimeAsync(1000);
        for (const s of [host, guest]) if (!s.closed) s.receive(send({ t: 'ping', ts: t }));
      }
    };
    // a long time after the room was opened, but only a few seconds into a healthy match: the alarm must not abort it
    await live(20_000);
    await w.room.alarm();
    expect(host.got('end')).toHaveLength(0);
    expect(host.closed).toBeNull();
    expect(w.storage.alarms.length).toBeGreaterThan(alarmsBefore); // re-armed while sockets remain
  });

  it('still expires a room that is genuinely past its limit if the timer missed it', async () => {
    const w = makeRoom({ LOBBY_TIMEOUT_MS: '5000' });
    const s = await w.connect();
    w.hello(s, 'host');
    await vi.advanceTimersByTimeAsync(1000);
    await w.room.alarm();
    expect(s.closed).toBeNull();
    vi.setSystemTime(Date.now() + 10_000); // the clock moved on without the interval running (stuck timer)
    await w.room.alarm();
    expect(s.got('error').at(-1)).toMatchObject({ code: 'timeout' });
    expect(s.closed).not.toBeNull();
  });
});


describe('socket identity and lifecycle', () => {
  it('reclaims a silent handshake once even if close and late frames follow the deadline', async () => {
    const w = makeRoom();
    const s = await w.connect();
    await vi.advanceTimersByTimeAsync(9999);
    expect(s.closed).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.closed?.code).toBe(1008);
    s.close();
    w.hello(s, 'host');
    await w.flush();
    expect(w.gateOps().filter(op => op === 'release')).toHaveLength(1);
    expect(s.sent).toHaveLength(0);
  });

  it.each([
    '{', send({ t: 'ready', ready: true }),
    send({ t: 'hello', simVersion: 'v1', room: 'FGHJK', token: 'tok-host' }),
    send({ t: 'hello', simVersion: 'v1', room: 'ABCDE', token: '' }),
  ])('rejects invalid first message %s', async raw => {
    const s = await makeRoom().connect();
    s.receive(raw);
    expect(s.closed?.code).toBe(1008);
    expect(s.sent).toHaveLength(0);
  });

  it.each([
    send({ t: 'hello', simVersion: 'v1', room: 'ABCDE', role: 'guest', token: 'tok-guest' }),
    send({ t: 'in', frames: [[1, 15]], ack: 0 }),
    send({ t: 'in', frames: [[1, 0]], ack: 0, side: 'away' }),
    send({ t: 'hash', tick: 61, h: 'invalid', e: 0 }),
    send({ t: 'joined', token: 'tok-guest', side: 'away', peer: true }),
  ])('refuses identity changes and invalid client frames %s', async raw => {
    const w = makeRoom();
    const { host, guest } = await pairUp(w);
    host.receive(raw);
    expect(host.closed?.code).toBe(1008);
    expect(guest.got('in')).toHaveLength(0);
    expect(guest.closed).toBeNull();
  });

  it('only the returning credential replaces the active player and stale traffic is ignored', async () => {
    const w = makeRoom();
    const { host, guest } = await pairUp(w);
    await vi.advanceTimersByTimeAsync(3500);
    const stranger = await w.connect();
    stranger.receive(send({ t: 'hello', simVersion: 'v1', room: 'ABCDE', token: 'different', role: 'host' }));
    expect(stranger.got('error')).toMatchObject([{ code: 'full' }]);
    expect(host.closed).toBeNull();
    const next = await w.connect();
    w.hello(next, 'host');
    expect(host.closed).not.toBeNull();
    expect(next.got('start')).toMatchObject([{ side: 'home' }]);
    const input = send({ t: 'in', frames: [[1, 0]], ack: 0 });
    const count = guest.got('in').length;
    host.receive(input);
    expect(guest.got('in')).toHaveLength(count);
    next.receive(input);
    expect(guest.got('in')).toHaveLength(count + 1);
  });

  it('retains lifecycle evidence without room codes or nested seat tokens', async () => {
    const w = makeRoom({ ENVIRONMENT: 'staging', DEBUG_ENDPOINT: '1' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await pairUp(w);
      await vi.advanceTimersByTimeAsync(3500);
      const url = 'https://x/debug/ABCDE/log';
      expect(await w.room.open(new Request(url))).toMatchObject({ status: 404 });
      const response = await w.room.open(new Request(url, { headers: { 'x-arena-debug': '1' } }));
      const body = await (response as Response).text();
      expect(body).toContain('"start"');
      expect(body + JSON.stringify(log.mock.calls)).not.toMatch(/tok-host|tok-guest|ABCDE/);
    } finally {
      log.mockRestore();
    }
  });
});

it('releases a voluntary leave even when the client never initiates a socket close', async () => {
  const w = makeRoom();
  const host = await w.connect();
  w.hello(host, 'host');
  host.receive(send({ t: 'leave' }));
  await w.flush();
  expect(host.closed).not.toBeNull();
  expect(w.gateOps()).toEqual(['release']);
});

it('a rejected guest cannot pin the build while a real host handshake is pending', async () => {
  const w = makeRoom();
  const host = await w.connect();
  const guest = await w.connect();
  guest.receive(send({ t: 'hello', simVersion: 'other', room: 'ABCDE', role: 'guest', token: 'tok-guest' }));
  expect(guest.got('error')).toMatchObject([{ reason: 'not-found' }]);
  w.hello(host, 'host');
  expect(host.got('joined')).toHaveLength(1);
});

it('drops a guest whose first reply fails, freeing the seat and lease before auto-start', async () => {
  const w = makeRoom();
  const host = await w.connect();
  w.hello(host, 'host');
  const guest = await w.connect();
  vi.spyOn(guest, 'send').mockImplementation(() => { throw new Error('socket closed'); });
  w.hello(guest, 'guest');
  await vi.advanceTimersByTimeAsync(20_000);
  await w.flush();
  expect(guest.closed).not.toBeNull();
  expect(w.gateOps().filter(op => op === 'release')).toHaveLength(1);
  expect(host.got('start')).toHaveLength(0);
  const replacement = await w.connect();
  replacement.receive(send({ t: 'hello', role: 'guest', room: 'ABCDE', simVersion: 'v1', token: 'new-guest' }));
  expect(replacement.got('joined')).toMatchObject([{ side: 'away' }]);
});
