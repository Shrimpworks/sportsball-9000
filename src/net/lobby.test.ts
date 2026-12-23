// Ready-up waiting room: relay state machine (virtual clock), client plumbing, and a full match behind it.
import { describe, expect, it } from 'vitest';
import type { MatchParams } from './protocol';
import { type LobbyMessage, parseMessage, send } from './protocol';
import { RelayCore } from './relay-core';
import { RollbackClient } from './rollback-client';
import { ToySim } from './testkit';
import { runRollback } from './testkit-rb';
import type { Transport } from './transport';

const RU = { deadlineMs: 15_000, countdownMs: 3_000 };
const params: MatchParams = { seed: 99, preset: 'toy', difficulty: { home: 'pro', away: 'pro' }, inputDelay: 2 };

function setup(readyUp: typeof RU | false = RU) {
  const clock = { now: 1000 };
  const relay = new RelayCore({ now: () => clock.now, simVersion: 'v', roomCode: 'ABCDE', makeParams: () => params, mode: 'rollback', readyUp });
  let starts = 0;
  const conn = (role: 'host' | 'guest', token = `tok-${role}`) => {
    const sent: string[] = [];
    let onMsg: (m: string) => void = () => {};
    let onCls: () => void = () => {};
    const t: Transport = { kind: 'fake', send: (m) => sent.push(m), onMessage: (cb) => (onMsg = cb), onClose: (cb) => (onCls = cb), close: () => {} };
    relay.connect(t);
    const api = {
      sent,
      say: (m: Parameters<typeof send>[0]) => onMsg(send(m)),
      hello: (ai?: import('../game/types').Difficulty) => api.say({ t: 'hello', simVersion: 'v', room: 'ABCDE', token, role, ...(ai ? { ai } : {}) }),
      ready: (flag?: boolean) => api.say(flag === undefined ? { t: 'ready' } : { t: 'ready', ready: flag }),
      leave: () => onCls(),
      all: <T extends string>(type: T) => sent.map((m) => parseMessage(m)!).filter((m) => m.t === type),
      lobby: (): LobbyMessage | undefined => api.all('lobby').at(-1) as LobbyMessage | undefined,
      started: () => api.all('start').length > 0,
    };
    return api;
  };
  const advance = (ms: number, step = 20) => {
    for (let t = 0; t < ms; t += step) {
      clock.now += step;
      relay.process();
    }
  };
  return { relay, clock, conn, advance, startsSeen: () => starts++ };
}

describe('relay waiting room', () => {
  it('one player = waiting (no timer); the second player starts READY-UP with the full 15 s', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    host.hello();
    expect(host.lobby()).toMatchObject({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false } }, remainingMs: 0 });
    advance(5000);
    expect(host.started()).toBe(false); // alone: never auto-starts
    const guest = conn('guest');
    guest.hello();
    expect(host.lobby()).toMatchObject({ phase: 'readyup', seats: { home: { present: true }, away: { present: true } }, remainingMs: 15_000 });
    expect(guest.lobby()?.phase).toBe('readyup');
  });

  it('a guest cannot open a room: a code nobody hosts is refused as not-found; once the host is in, the guest joins', () => {
    const { conn, relay } = setup();
    const early = conn('guest', 'tok-early');
    early.hello();
    expect(early.all('error').at(-1)).toMatchObject({ code: 'room', reason: 'not-found' });
    expect(early.lobby()).toBeUndefined();
    const host = conn('host');
    host.hello();
    const guest = conn('guest');
    guest.hello();
    expect(guest.lobby()?.phase).toBe('readyup');
    expect(relay.phase).toBe('lobby');
  });

  it('auto-starts at the 15 s deadline although nobody is ready; start params are the relay params', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    advance(14_900);
    expect(host.started()).toBe(false);
    advance(200);
    for (const c of [host, guest]) {
      expect(c.started()).toBe(true);
      expect(c.all('start')[0]).toMatchObject({ params, resume: false });
    }
    expect(host.all('start')[0]).toMatchObject({ side: 'home' });
    expect(guest.all('start')[0]).toMatchObject({ side: 'away' });
  });

  it('both ready: 3 s countdown (not immediate), then start', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    advance(2000);
    host.ready(true);
    expect(host.lobby()).toMatchObject({ phase: 'readyup', seats: { home: { ready: true }, away: { ready: false } } });
    guest.ready(true);
    expect(guest.lobby()).toMatchObject({ phase: 'countdown', startsInMs: 3000, remainingMs: 13_000 });
    advance(2900);
    expect(host.started()).toBe(false);
    advance(200);
    expect(host.started()).toBe(true);
    expect(guest.started()).toBe(true);
  });

  it('both ready with less than 3 s to the deadline: the deadline wins', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    advance(13_500);
    host.ready();
    guest.ready();
    expect(host.lobby()?.startsInMs).toBe(1500);
    advance(1400);
    expect(host.started()).toBe(false);
    advance(200);
    expect(host.started()).toBe(true);
  });

  it('ready is a toggle until the countdown; one ready player does not shorten the wait', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    host.ready(true);
    host.ready(false);
    expect(host.lobby()?.seats.home.ready).toBe(false);
    host.ready(true);
    advance(10_000);
    expect(host.started()).toBe(false); // only one ready: waits for the deadline
    guest.ready(true); // second ready: the countdown begins
    expect(host.lobby()?.phase).toBe('countdown');
    expect(host.lobby()?.seats.away.ready).toBe(true);
  });

  it('a player leaving READY-UP cancels the timer; rejoining restarts the full 15 s with ready flags cleared', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    host.ready();
    advance(6000);
    guest.leave();
    expect(host.lobby()).toMatchObject({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false } }, remainingMs: 0 });
    advance(20_000);
    expect(host.started()).toBe(false); // no auto-start while alone
    const guest2 = conn('guest');
    guest2.hello();
    expect(guest2.lobby()).toMatchObject({ phase: 'readyup', remainingMs: 15_000, seats: { home: { ready: false }, away: { ready: false } } });
    advance(14_900);
    expect(host.started()).toBe(false);
    advance(200);
    expect(host.started()).toBe(true);
  });

  it('leaving during the countdown cancels the start', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    host.ready();
    guest.ready();
    advance(1500);
    guest.leave();
    advance(5000);
    expect(host.started()).toBe(false);
    expect(host.lobby()?.phase).toBe('waiting');
  });

  it('un-ready is ignored once the kickoff countdown runs', () => {
    const { conn } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    host.ready();
    guest.ready();
    guest.ready(false);
    expect(host.lobby()).toMatchObject({ phase: 'countdown', seats: { away: { ready: true } } });
  });

  it('snapshots repeat about once a second with a growing n and shrinking remainingMs', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    const before = host.all('lobby').length;
    advance(5000);
    const snaps = host.all('lobby').slice(before - 1) as LobbyMessage[];
    expect(snaps.length).toBeGreaterThanOrEqual(5);
    for (let i = 1; i < snaps.length; i++) {
      expect(snaps[i]!.n).toBeGreaterThan(snaps[i - 1]!.n);
      expect(snaps[i]!.remainingMs).toBeLessThan(snaps[i - 1]!.remainingMs);
    }
  });

  it('legacy (readyUp off): both ready starts at once and no lobby messages are sent', () => {
    const { conn } = setup(false);
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    host.ready();
    guest.ready();
    expect(host.started()).toBe(true);
    expect(host.all('lobby')).toHaveLength(0);
  });
});

describe('lobby protocol', () => {
  it('validates lobby and ready messages', () => {
    const good = { t: 'lobby', n: 3, phase: 'readyup', seats: { home: { present: true, ready: false }, away: { present: true, ready: true } }, remainingMs: 9000 } as const;
    expect(parseMessage(send(good))).toMatchObject({ t: 'lobby', n: 3 });
    expect(parseMessage(send({ ...good, phase: 'bogus' as never }))).toBeNull();
    expect(parseMessage(send({ ...good, remainingMs: -1 }))).toBeNull();
    expect(parseMessage(JSON.stringify({ v: 1, t: 'lobby', n: 1, phase: 'waiting', seats: {}, remainingMs: 0 }))).toBeNull();
    expect(parseMessage(send({ t: 'ready', ready: false }))).toMatchObject({ ready: false });
    expect(parseMessage(send({ t: 'ready' }))).toMatchObject({ t: 'ready' });
    expect(parseMessage(JSON.stringify({ v: 1, t: 'ready', ready: 'yes' }))).toBeNull();
  });
});

describe('client waiting room', () => {
  const mkClient = () => {
    const clock = { now: 0 };
    const sent: string[] = [];
    let onMsg: (m: string) => void = () => {};
    const t: Transport = { kind: 'fake', send: (m) => sent.push(m), onMessage: (cb) => (onMsg = cb), onClose: () => {}, close: () => {} };
    const c = new RollbackClient({ transport: t, now: () => clock.now, room: 'ABCDE', token: 'tok', simVersion: 'v', createSim: (p) => new ToySim(p.seed, 100), sample: () => ({ move: { x: 0, y: 0 } }), role: 'host' });
    const lobby = (n: number, ready: boolean, remainingMs = 15_000): LobbyMessage => ({ v: 1, t: 'lobby', n, phase: 'readyup', seats: { home: { present: true, ready }, away: { present: true, ready: false } }, remainingMs });
    const deliver = (m: object) => onMsg(JSON.stringify(m));
    return { c, clock, sent, deliver, lobby };
  };

  it('interpolates the relative countdown locally and ignores older or duplicate snapshots', () => {
    const { c, clock, deliver, lobby } = mkClient();
    deliver({ v: 1, t: 'joined', side: 'home', token: 'tok', peer: true });
    deliver(lobby(5, false, 15_000));
    clock.now += 4000;
    expect(c.lobbyRemainingMs()).toBe(11_000);
    deliver(lobby(4, true, 1)); // older: ignored
    expect(c.lobby?.n).toBe(5);
    deliver(lobby(5, true, 1)); // duplicate: ignored
    expect(c.lobbyRemainingMs()).toBe(11_000);
    deliver(lobby(6, false, 10_000));
    expect(c.lobbyRemainingMs()).toBe(10_000);
  });

  it('setReady sends the toggle, retries until the relay confirms, then adopts relay resets', () => {
    const { c, clock, sent, deliver, lobby } = mkClient();
    deliver({ v: 1, t: 'joined', side: 'home', token: 'tok', peer: true });
    deliver(lobby(1, false));
    const readies = () => sent.filter((m) => JSON.parse(m).t === 'ready').length;
    const base = readies();
    c.setReady(true);
    expect(JSON.parse(sent.filter((m) => JSON.parse(m).t === 'ready')[base]!)).toMatchObject({ t: 'ready', ready: true });
    expect(c.isReady).toBe(true); // optimistic
    clock.now += 250;
    c.pump();
    expect(readies()).toBe(base + 2); // not confirmed yet: repeated
    deliver(lobby(2, true));
    clock.now += 250;
    c.pump();
    expect(readies()).toBe(base + 2); // confirmed: stop repeating
    deliver(lobby(3, false)); // relay reset (peer left)
    expect(c.isReady).toBe(false);
    clock.now += 500;
    c.pump();
    expect(readies()).toBe(base + 2); // and does NOT re-send the old ready=true
  });
});

describe('match behind the waiting room (rollback over the relay)', () => {
  it('starts after the 3 s countdown and stays identical to the zero-lag oracle', () => {
    const r = runRollback({ link: { latencyMs: 20 }, readyUp: RU, simLength: 900 });
    expect(r.home.sim?.finished && r.away.sim?.finished).toBe(true);
    expect(r.home.sim!.hash()).toBe(r.oracleHash());
    expect(r.away.sim!.hash()).toBe(r.oracleHash());
    expect(r.relay.stats.desyncs).toBe(0);
  });
});

describe('room AI level (host setting)', () => {
  it('the host picks it; the lobby shows it; both start messages carry it; a guest cannot change it', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello('legend');
    expect(host.lobby()?.ai).toBe('legend');
    guest.hello('rookie'); // ignored: not the host
    expect(guest.lobby()?.ai).toBe('legend');
    advance(15_200);
    for (const c of [host, guest]) expect(c.all('start')[0]).toMatchObject({ params: { difficulty: { home: 'legend', away: 'legend' }, seed: 99 } });
  });

  it('authorisation is by the token of the seat created as host, not by a claimed role (even after a rematch swap)', () => {
    const { conn } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello('legend');
    guest.hello();
    // the guest reconnects on a NEW socket with its own token but claims role 'host' and an ai value
    const evil = conn('host', 'tok-guest');
    evil.hello('rookie');
    expect(host.lobby()?.ai).toBe('legend');
    expect(evil.lobby()?.ai).toBe('legend');
    // the real host token may still change it while in the lobby
    const real = conn('host', 'tok-host');
    real.hello('amateur');
    expect(real.lobby()?.ai).toBe('amateur');
  });

  it('without a choice the server default stays; invalid levels are rejected by the parser', () => {
    const { conn, advance } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    expect(host.lobby()?.ai).toBeUndefined();
    advance(15_200);
    expect(host.all('start')[0]).toMatchObject({ params: { difficulty: { home: 'pro', away: 'pro' } } });
    expect(parseMessage(JSON.stringify({ v: 1, t: 'hello', simVersion: 'v', room: 'ABCDE', token: 't', role: 'host', ai: 'godlike' }))).toBeNull();
    expect(parseMessage(send({ t: 'hello', simVersion: 'v', room: 'ABCDE', token: 't', role: 'host', ai: 'allstar' }))).not.toBeNull();
  });
});

describe('join refusals carry a reason (one distinct message per case)', () => {
  it('third person in a full lobby: full / two-players; the two players are untouched', () => {
    const { conn } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    const third = conn('guest', 'tok-third');
    third.hello();
    expect(third.all('error').at(-1)).toMatchObject({ code: 'full', reason: 'two-players' });
    expect(host.lobby()?.phase).toBe('readyup');
  });

  it('someone joining while a match runs: full / in-match', () => {
    const { conn, advance } = setup();
    conn('host').hello();
    conn('guest').hello();
    advance(15_200);
    const late = conn('guest', 'tok-late');
    late.hello();
    expect(late.all('error').at(-1)).toMatchObject({ code: 'full', reason: 'in-match' });
  });

  it('a new person at a finished room: two-players while both are on the result screen, ended once one left', () => {
    const { conn, relay } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    (relay as unknown as { phase: string }).phase = 'finished';
    const a = conn('guest', 'tok-a');
    a.hello();
    expect(a.all('error').at(-1)).toMatchObject({ code: 'full', reason: 'two-players' });
    guest.leave();
    const b = conn('guest', 'tok-b');
    b.hello();
    expect(b.all('error').at(-1)).toMatchObject({ code: 'room', reason: 'ended' });
    expect(relay.phase).toBe('finished'); // the host's result screen was not reset under them
    expect(host.all('error')).toHaveLength(0);
  });

  it('the reason survives parsing; an unknown reason is dropped, the error kept', () => {
    expect(parseMessage(send({ t: 'error', code: 'room', message: 'x', reason: 'not-found' }))).toMatchObject({ reason: 'not-found' });
    const odd = parseMessage(JSON.stringify({ v: 1, t: 'error', code: 'full', message: 'x', reason: 'martians' }));
    expect(odd).toMatchObject({ t: 'error', code: 'full' });
    expect(odd).not.toHaveProperty('reason');
  });
});

describe('DEV MODE match-scope params (staging/dev relays only)', () => {
  const room = (devParams: boolean) => {
    const clock = { now: 1000 };
    const relay = new RelayCore({ now: () => clock.now, simVersion: 'v', roomCode: 'ABCDE', makeParams: () => params, mode: 'rollback', readyUp: RU, devParams });
    const conn = (role: 'host' | 'guest', extra: Record<string, unknown> = {}) => {
      const sent: string[] = [];
      let onMsg: (m: string) => void = () => {};
      relay.connect({ kind: 'fake', send: (m) => sent.push(m), onMessage: (cb) => (onMsg = cb), onClose: () => {}, close: () => {} });
      onMsg(JSON.stringify({ v: 1, t: 'hello', simVersion: 'v', room: 'ABCDE', token: `tok-${role}`, role, ...extra }));
      return sent;
    };
    const advance = (ms: number) => {
      for (let t = 0; t < ms; t += 20) {
        clock.now += 20;
        relay.process();
      }
    };
    return { conn, advance };
  };
  const startOf = (sent: string[]) => sent.find((m) => parseMessage(m)?.t === 'start')!;

  it('a normal match is byte-for-byte what it was: no `dev` key in the start message or the lobby, even on a staging relay', () => {
    for (const devParams of [false, true]) {
      const { conn, advance } = room(devParams);
      const host = conn('host');
      conn('guest');
      advance(15_200);
      expect(startOf(host)).toBe(send({ t: 'start', params, resume: false, side: 'home' }));
      expect(host.some((m) => m.includes('"dev"'))).toBe(false);
    }
  });

  it('staging/dev relay: the host\'s dev settings reach BOTH players in the lobby and the start params; a guest cannot set them', () => {
    const { conn, advance } = room(true);
    const host = conn('host', { dev: { aiStyle: 'attacking' } });
    const guest = conn('guest', { dev: { aiStyle: 'evil' } });
    expect((parseMessage(guest.filter((m) => parseMessage(m)?.t === 'lobby').at(-1)!) as LobbyMessage).dev).toEqual({ aiStyle: 'attacking' });
    advance(15_200);
    // The DEV menu's AI style becomes MatchParams.aiStyle for both sides (the field the sim reads).
    for (const s of [host, guest]) expect(parseMessage(startOf(s))).toEqual({ v: 1, t: 'start', resume: false, side: s === host ? 'home' : 'away', params: { ...params, dev: { aiStyle: 'attacking' }, aiStyle: { home: 'attacking', away: 'attacking' } } });
  });

  it('AI style standard (or any non-style dev setting) adds no MatchParams.aiStyle', () => {
    for (const dev of [{ aiStyle: 'standard' }, { other: 'on' }, { aiStyle: 'evil' }]) {
      const { conn, advance } = room(true);
      const host = conn('host', { dev });
      conn('guest');
      advance(15_200);
      expect(parseMessage(startOf(host)), JSON.stringify(dev)).not.toHaveProperty('params.aiStyle');
    }
  });

  it('production relay: the dev settings are stripped (start params as normal)', () => {
    const { conn, advance } = room(false);
    const host = conn('host', { dev: { aiStyle: 'attacking' } });
    const guest = conn('guest');
    advance(15_200);
    for (const s of [host, guest]) expect(startOf(s)).toBe(send({ t: 'start', params, resume: false, side: s === host ? 'home' : 'away' })); // no dev, no aiStyle
  });

  it('the parser rejects malformed dev settings (shape, size, characters)', () => {
    const hello = { v: 1, t: 'hello', simVersion: 'v', room: 'ABCDE', token: 't', role: 'host' };
    expect(parseMessage(JSON.stringify({ ...hello, dev: { aiStyle: 'attacking' } }))).not.toBeNull();
    for (const dev of [[], 'x', { aiStyle: 3 }, { 'Bad Key': 'x' }, { k: 'a b' }, { k: 'x'.repeat(33) }, Object.fromEntries([...'abcdefghi'].map((c) => [c, 'x']))]) {
      expect(parseMessage(JSON.stringify({ ...hello, dev })), JSON.stringify(dev)).toBeNull();
    }
    expect(parseMessage(send({ t: 'start', params: { ...params, dev: { aiStyle: 'x y' } }, resume: false }))).toBeNull();
  });
});

describe('relay start guard and expiry (daily cap, lobby timeout)', () => {
  const room = (guard: () => boolean) => {
    const clock = { now: 1000 };
    const relay = new RelayCore({ now: () => clock.now, simVersion: 'v', roomCode: 'ABCDE', makeParams: () => params, mode: 'rollback', readyUp: RU, startGuard: guard });
    return { relay, clock };
  };
  const join = (relay: RelayCore, role: 'host' | 'guest') => {
    const sent: string[] = [];
    let closed = false;
    let onMsg: (m: string) => void = () => {};
    const t: Transport = { kind: 'fake', send: (m) => sent.push(m), onMessage: (cb) => (onMsg = cb), onClose: () => {}, close: () => (closed = true) };
    relay.connect(t);
    onMsg(send({ t: 'hello', simVersion: 'v', room: 'ABCDE', token: `tok-${role}`, role }));
    return { got: (type: string) => sent.map((m) => parseMessage(m)!).filter((m) => m.t === type), closed: () => closed };
  };

  it('a refused start tells both players "busy" and closes the room', () => {
    const { relay, clock } = room(() => false);
    const a = join(relay, 'host');
    const b = join(relay, 'guest');
    clock.now += 15_100;
    relay.process();
    for (const p of [a, b]) {
      expect(p.got('start')).toHaveLength(0);
      expect(p.got('error').at(-1)).toMatchObject({ code: 'busy' });
      expect(p.closed()).toBe(true);
    }
    expect(relay.phase).toBe('lobby');
  });

  it('an allowed start is unchanged', () => {
    const { relay, clock } = room(() => true);
    const a = join(relay, 'host');
    join(relay, 'guest');
    clock.now += 15_100;
    relay.process();
    expect(a.got('start').length).toBeGreaterThan(0);
  });

  it('expire(lobby-timeout) closes a waiting room with a friendly timeout error; expire(match-limit) aborts a match', () => {
    const { relay, clock } = room(() => true);
    const a = join(relay, 'host');
    relay.expire('lobby-timeout');
    expect(a.got('error').at(-1)).toMatchObject({ code: 'timeout' });
    expect(a.closed()).toBe(true);
    const r2 = room(() => true);
    const h = join(r2.relay, 'host');
    const g = join(r2.relay, 'guest');
    r2.clock.now += 15_100;
    r2.relay.process();
    r2.relay.expire('match-limit');
    expect(r2.relay.phase).toBe('ended');
    expect(h.got('end').at(-1)).toMatchObject({ reason: 'abort' });
    expect(g.got('end').at(-1)).toMatchObject({ reason: 'abort' });
    void clock;
  });
});

describe('snapshots are only relayed for an open desync (rollback rooms)', () => {
  it('an unsolicited snapshot is dropped, not forwarded to the other player', () => {
    const { conn } = setup();
    const host = conn('host');
    const guest = conn('guest');
    host.hello();
    guest.hello();
    host.say({ t: 'snapshot', tick: 60, state: '{}' });
    expect(guest.all('snapshot')).toHaveLength(0);
  });
});

