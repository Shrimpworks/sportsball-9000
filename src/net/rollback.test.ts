import { describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { MatchSim, matchSimVersion } from './match-sim';
import { predictCode, Rollback } from './rollback';
import { ToySim } from './testkit';
import { runRollback } from './testkit-rb';

const finished = (r: ReturnType<typeof runRollback>) => !!r.home.sim?.finished && !!r.away.sim?.finished;
const oracle = (r: ReturnType<typeof runRollback>) => {
  const h = r.oracleHash();
  expect(r.home.sim!.hash()).toBe(h);
  expect(r.away.sim!.hash()).toBe(h);
};

describe('prediction', () => {
  it('keeps direction and sprint, drops the action', () => {
    expect(predictCode(3 | (2 << 4) | 64)).toBe(3 | 64);
    expect(predictCode(0)).toBe(0);
  });
});

describe('rollback over the relay (toy sim)', () => {
  it('no latency: identical to the zero-lag oracle', () => {
    const r = runRollback({ link: { latencyMs: 0 } });
    expect(finished(r)).toBe(true);
    oracle(r);
    expect(r.relay.stats.desyncs).toBe(0);
  });

  it('RTT 150 (37 ms per hop), jitter 20, 2% loss, unordered: oracle equality, no desync', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const r = runRollback({ seed, link: { latencyMs: 37, jitterMs: 20, lossRate: 0.02 } });
      expect(finished(r), `seed ${seed} finished`).toBe(true);
      oracle(r);
      expect(r.relay.stats.desyncs).toBe(0);
      expect(r.home.rb!.stats.unrecoverable + r.away.rb!.stats.unrecoverable).toBe(0);
    }
  });

  it('actually rolls back under latency, and does not stall at RTT 150', () => {
    const r = runRollback({ seed: 3, link: { latencyMs: 37, jitterMs: 10 } });
    expect(r.home.rb!.stats.rollbacks + r.away.rb!.stats.rollbacks).toBeGreaterThan(5);
    expect(r.home.rb!.stats.stalls + r.away.rb!.stats.stalls).toBe(0);
    expect(Math.max(r.home.rb!.stats.maxDepth, r.away.rb!.stats.maxDepth)).toBeLessThanOrEqual(8);
  });

  it('very high latency stalls past the window but still ends identically', () => {
    const r = runRollback({ seed: 5, link: { latencyMs: 150, jitterMs: 30, lossRate: 0.02 }, maxMs: 200_000 });
    expect(finished(r)).toBe(true);
    oracle(r);
    expect(r.home.rb!.stats.stalls + r.away.rb!.stats.stalls).toBeGreaterThan(0);
  });

  it('a frozen player is neutral-filled by the relay; both clients converge on the oracle', () => {
    const r = runRollback({ link: { latencyMs: 20 }, afk: { side: 'away', fromMs: 4000, toMs: 9000 } });
    expect(finished(r)).toBe(true);
    oracle(r);
    expect(r.relay.stats.filled.away).toBeGreaterThan(100);
    expect(r.relay.stats.filled.home).toBeLessThan(400); // only the post-match tail
  });

  it('reconnect within 30 s replays the log and ends on the oracle', () => {
    const r = runRollback({ link: { latencyMs: 20 }, drop: { side: 'away', atMs: 5000, reconnectAtMs: 12000 } });
    expect(r.relay.endReason?.reason).toBe('finished');
    oracle(r);
  });

  it('forfeits after 30 s', () => {
    const r = runRollback({ link: { latencyMs: 20 }, drop: { side: 'away', atMs: 3000, reconnectAtMs: 60_000 }, simLength: 6000, maxMs: 70_000 });
    expect(r.relay.endReason).toEqual({ reason: 'forfeit', winner: 'home' });
  });

  it('a hash mismatch is resynced from the host snapshot; the match ends on the oracle', () => {
    const r = runRollback({ link: { latencyMs: 20 }, corrupt: [{ side: 'away', atTick: 300 }] });
    expect(finished(r)).toBe(true);
    expect(r.relay.stats.desyncs).toBe(1);
    oracle(r);
  });

  it('frame-advantage throttling pulls a client that started early back in line', () => {
    const r = runRollback({ link: { latencyMs: 20 }, startSkewMs: 600 });
    expect(finished(r)).toBe(true);
    oracle(r);
    expect(r.home.stats.throttledSlots).toBeGreaterThan(0);
  });
});

describe('handshake and lifecycle hardening (findings from the lockstep harness)', () => {
  it('explicit roles: the host gets the home seat and the guest the away seat', () => {
    const r = runRollback({ explicitRoles: true, link: { latencyMs: 20 } });
    expect(r.home.side).toBe('home');
    expect(r.away.side).toBe('away');
    expect(finished(r)).toBe(true);
    oracle(r);
  });

  it('simultaneous hellos under 5% loss and jitter always start and finish (30 seeds)', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const r = runRollback({ seed, simLength: 180, link: { latencyMs: 25, jitterMs: 15, lossRate: 0.05 }, maxMs: 30_000 });
      expect(finished(r), `seed ${seed}`).toBe(true);
      oracle(r);
    }
  });

  it('a lost result message is retried until the relay ends the match (25% loss)', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const r = runRollback({ seed, simLength: 240, link: { latencyMs: 20, lossRate: 0.25 }, maxMs: 60_000, settleMs: 4000 });
      expect(r.home.endInfo?.reason, `seed ${seed} home`).toBe('finished');
      expect(r.away.endInfo?.reason, `seed ${seed} away`).toBe('finished');
    }
  });

  it('refuses a zero (or tiny) neutral-fill deadline', async () => {
    const { RelayCore } = await import('./relay-core');
    const base = { now: () => 0, simVersion: null, roomCode: 'ABCDE', makeParams: () => ({ seed: 1, preset: 'x', difficulty: { home: 'pro' as const, away: 'pro' as const }, inputDelay: 2 }) };
    expect(() => new RelayCore({ ...base, slackMs: 0 })).toThrow();
    expect(() => new RelayCore({ ...base, mode: 'rollback', fillAfterMs: 50 })).toThrow();
    expect(() => new RelayCore({ ...base, mode: 'rollback', fillAfterMs: 500 })).not.toThrow();
  });

  it('an AFK player who returns controls their athlete again (no neutral input for the rest of the match)', () => {
    const r = runRollback({ link: { latencyMs: 20 }, afk: { side: 'away', fromMs: 4000, toMs: 9000 } });
    oracle(r);
    const log = r.relay.authoritativeLog();
    const awayMoves = log.slice(700, 1700).filter((t) => t[1] !== 0).length;
    expect(awayMoves).toBeGreaterThan(300);
  });
});

describe('DEV MODE match-scope params, end to end on the virtual network', () => {
  it('a staging match with a dev param starts for both players with identical hash checkpoints (and equals the oracle)', () => {
    const r = runRollback({ explicitRoles: true, devParams: true, hostDev: { aiStyle: 'attacking' }, link: { latencyMs: 40 } }); // host hello first: a guest cannot open a room
    expect(r.home.params?.dev).toEqual({ aiStyle: 'attacking' });
    expect(r.away.params?.dev).toEqual({ aiStyle: 'attacking' });
    expect(finished(r)).toBe(true);
    expect(r.relay.stats.desyncs).toBe(0);
    oracle(r);
  });

  it('a production relay strips them: both players run a normal match', () => {
    const r = runRollback({ explicitRoles: true, hostDev: { aiStyle: 'attacking' }, link: { latencyMs: 20 } });
    expect(r.home.params).not.toHaveProperty('dev');
    expect(r.away.params).not.toHaveProperty('dev');
    expect(finished(r)).toBe(true);
    oracle(r);
  });
});

describe('stale and finished rooms', () => {
  it('a finished room refuses a NEW person while someone is in it, and resets once empty (fresh lobby, build forgotten)', async () => {
    const { RelayCore } = await import('./relay-core');
    const { createLink, VirtualNet } = await import('./loopback');
    const { send, parseMessage } = await import('./protocol');
    const net = new VirtualNet();
    const relay = new RelayCore({ now: net.now, simVersion: null, roomCode: 'ABCDE', mode: 'rollback', makeParams: () => ({ seed: 1, preset: 'x', difficulty: { home: 'pro', away: 'pro' }, inputDelay: 2 }) });
    const join = (token: string, version: string, role?: 'host' | 'guest') => {
      const link = createLink(net, { latencyMs: 1 });
      relay.connect(link.b);
      const got: string[] = [];
      link.a.onMessage((m) => got.push(parseMessage(m)?.t === 'error' ? (JSON.parse(m) as { code: string }).code : (JSON.parse(m) as { t: string }).t));
      link.a.send(send({ t: 'hello', simVersion: version, room: 'ABCDE', token, ...(role ? { role } : {}) }));
      net.advanceTo(net.now() + 10);
      return { link, got };
    };
    const a = join('ta', 'v1', 'host');
    expect(a.got).toContain('joined');
    // Old build identity still adopted while a seat exists: a different build is refused...
    expect(join('tb', 'v2', 'guest').got).toContain('version');
    // ...but an EMPTY lobby forgets it: after the host leaves, a rebuilt client can join.
    a.link.a.close();
    net.advanceTo(net.now() + 10);
    const tc = join('tc', 'v2', 'host');
    expect(tc.got).toContain('joined');
    // A finished room with a player still in it: a NEW person is told the match ended (it is not reset under them)...
    (relay as unknown as { phase: string }).phase = 'finished';
    expect(join('td', 'v3', 'guest').got).toContain('room');
    expect(join('te', 'v3', 'host').got).toContain('room');
    expect(relay.phase).toBe('finished');
    // ...but an EMPTY finished room is reset for a new host reusing the code (fresh lobby, build identity forgotten).
    tc.link.a.close();
    net.advanceTo(net.now() + 10);
    expect(join('tf', 'v3', 'host').got).toContain('joined');
    expect(relay.phase).toBe('lobby');
  });

  it('a client surfaces a relay refusal and connection loss instead of idling silently', () => {
    const r = runRollback({ link: { latencyMs: 10 }, version: 'build-A', maxMs: 200 });
    expect(r.home.lastError).toBeNull();
    r.links.home.drop();
    expect(r.home.closed).toBe(true);
  });
});

describe('rollback on the real two-human match', () => {
  it('RTT 150, jitter 20, 2% loss: 2 full matches equal the zero-lag oracle', () => {
    for (const [seed, preset] of [[1, PRESETS[0]!.id], [2, PRESETS[1]!.id]] as const) {
      const r = runRollback({
        seed,
        version: matchSimVersion(),
        params: { preset },
        createSim: (p) => new MatchSim(p),
        link: { latencyMs: 37, jitterMs: 20, lossRate: 0.02 },
        maxMs: 400_000,
      });
      expect(finished(r), `seed ${seed}`).toBe(true);
      oracle(r);
      expect(r.relay.stats.desyncs).toBe(0);
    }
  }, 180_000);

  it('Rollback core alone: snapshot ring never exceeds the window plus a hash interval', () => {
    const sim = new ToySim(1, 400);
    const rb = new Rollback({ sim, side: 'home', sample: () => ({ move: { x: 0, y: 0 } }) });
    for (let i = 0; i < 400; i++) {
      rb.receiveActual('away', i, 0);
      rb.setOwnAuthority(i);
      rb.advance();
    }
    expect((rb as unknown as { ring: Map<number, unknown> }).ring.size).toBeLessThan(70);
  });
});

it('exposes only settled history, including batched ticks and a relay overwrite pending repair', () => {
  const sim = new ToySim(4, 100);
  const rb = new Rollback({ sim, side: 'home', sample: () => ({ move: { x: 1, y: 0 } }) });
  for (let i = 0; i < 16; i++) {
    rb.receiveActual('away', i, 0);
    rb.advance();
  }
  expect(rb.savedState(4)).toBeUndefined();
  rb.override('home', 12, 12, 0);
  rb.setOwnAuthority(16);
  expect(rb.presentationTick).toBe(12);
  expect(rb.savedState(13)).toBeUndefined();
  rb.advance();
  expect(rb.presentationTick).toBe(16);
  expect(rb.savedState(4)).toMatchObject({ tick: 4 });
  expect(rb.savedState(13)).toMatchObject({ tick: 13 });
  expect(rb.stats.rollbacks).toBe(1);
});
