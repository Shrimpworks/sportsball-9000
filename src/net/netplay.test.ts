import { describe, expect, it } from 'vitest';
import { send } from './protocol';
import { runLockstep, ToySim } from './testkit';

const same = (r: ReturnType<typeof runLockstep>) => r.home.sim!.hash() === r.away.sim!.hash();
const done = (r: ReturnType<typeof runLockstep>) => r.home.sim!.finished && r.away.sim!.finished;

describe('lockstep over the loopback relay', () => {
  it('finishes identically with no latency', () => {
    const r = runLockstep({ link: { latencyMs: 0 } });
    expect(done(r)).toBe(true);
    expect(same(r)).toBe(true);
    expect(r.relay.endReason).toEqual({ reason: 'finished', winner: null });
    expect(r.relay.stats.desyncs).toBe(0);
    expect(r.relay.stats.filled).toEqual({ home: 0, away: 0 });
  });

  it('10 matches at 100 ms latency, 30 ms jitter, 2% loss (unordered) end on identical hashes', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const r = runLockstep({ seed, link: { latencyMs: 100, jitterMs: 30, lossRate: 0.02 }, inputDelay: 4, slackMs: 600 });
      expect(done(r), `seed ${seed} finished`).toBe(true);
      expect(same(r), `seed ${seed} hashes`).toBe(true);
      expect(r.relay.stats.desyncs).toBe(0);
    }
  });

  it('input delay does not change the result of identical confirmed inputs', () => {
    const base = runLockstep({ seed: 3, link: { latencyMs: 10 }, inputDelay: 2 });
    expect(done(base) && same(base)).toBe(true);
    for (const d of [0, 4, 8]) {
      const r = runLockstep({ seed: 3, link: { latencyMs: 10 }, inputDelay: d });
      expect(done(r) && same(r)).toBe(true);
    }
  });

  it('a frozen (AFK / blurred) player gets neutral input and the other player never stalls', () => {
    const r = runLockstep({ link: { latencyMs: 20 }, afk: { side: 'away', fromMs: 4000, toMs: 9000 }, slackMs: 300 });
    expect(done(r)).toBe(true);
    expect(same(r)).toBe(true);
    const inMatch = r.relay.log.slice(0, 1800);
    expect(inMatch.filter((t) => (t[2] & 2) !== 0).length).toBeGreaterThan(100); // ~5 s of neutral ticks
    expect(inMatch.filter((t) => (t[2] & 1) !== 0).length).toBe(0); // the active player is never filled
    expect(inMatch.every((t) => (t[2] & 2) === 0 || t[1] === 0)).toBe(true); // filled input is neutral
    // The active player starved at most for the relay slack (400 ms) plus a round trip.
    expect(r.maxStallMs.home).toBeLessThan(550);
  });

  it('reconnect within 30 s replays the log and ends on the same hash', () => {
    const r = runLockstep({
      link: { latencyMs: 20 },
      drop: { side: 'away', atMs: 5000, reconnectAtMs: 12000 },
    });
    expect(r.relay.endReason?.reason).toBe('finished');
    expect(done(r)).toBe(true);
    expect(same(r)).toBe(true);
    expect(r.relay.stats.filled.away).toBeGreaterThan(300); // absent about 7 s: neutral
  });

  it('a player gone longer than 30 s forfeits', () => {
    const r = runLockstep({ link: { latencyMs: 20 }, drop: { side: 'away', atMs: 3000, reconnectAtMs: 60_000 }, simLength: 6000, maxMs: 70_000 });
    expect(r.relay.endReason).toEqual({ reason: 'forfeit', winner: 'home' });
    expect(r.home.endInfo?.winner).toBe('home');
  });

  it('a hash mismatch triggers a host snapshot resync and the match completes identically', () => {
    const r = runLockstep({ link: { latencyMs: 20 }, corrupt: [{ side: 'away', atTick: 300 }] });
    expect(done(r)).toBe(true);
    expect(same(r)).toBe(true);
    expect(r.relay.stats.desyncs).toBe(1);
    expect(r.home.stats.resyncs).toBe(1);
    expect(r.away.stats.resyncs).toBe(1);
    expect(r.relay.endReason?.reason).toBe('finished');
  });

  it('a second mismatch aborts the match', () => {
    const r = runLockstep({
      link: { latencyMs: 20 },
      corrupt: [{ side: 'away', atTick: 300 }, { side: 'away', atTick: 900 }],
    });
    expect(r.relay.endReason?.reason).toBe('abort');
    expect(r.home.state).toBe('ended');
  });

  it('a build mismatch is refused at hello', () => {
    const r = runLockstep({ simVersion: { away: 'other-build' }, maxMs: 3000 });
    expect(r.away.state).not.toBe('playing');
    expect(r.relay.phase).toBe('lobby');
  });

  it('garbage and out-of-order frames never crash the relay or a client', () => {
    const r = runLockstep({ link: { latencyMs: 5 }, simLength: 300 });
    const junk = ['', '{', '{"v":1,"t":"in","frames":[[99999,1]],"ack":5}', send({ t: 'hash', tick: 60, h: 'zz', e: 7 }), 'null', '{"v":1,"t":"conf","from":5,"ticks":[[1,2,3]]}'];
    for (const j of junk) {
      expect(() => r.links.home.b.send(j)).not.toThrow();
      expect(() => r.links.away.b.send(j)).not.toThrow();
    }
    r.net.advanceTo(r.net.now() + 100);
    expect(() => r.relay.process()).not.toThrow();
    expect(r.relay.stats.malformed + r.home.stats.ignored + r.away.stats.ignored).toBeGreaterThan(0);
  });

  it('toy sim is deterministic across snapshot/restore', () => {
    const a = new ToySim(5);
    const b = new ToySim(5);
    const i = { move: { x: 1, y: 0 } };
    for (let k = 0; k < 100; k++) a.step(i, i);
    b.restore(a.snapshot());
    for (let k = 0; k < 50; k++) { a.step(i, i); b.step(i, i); }
    expect(a.hash()).toBe(b.hash());
  });
});
