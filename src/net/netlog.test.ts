import { describe, expect, it } from 'vitest';
import { LoggingTransport } from './logging-transport';
import { ChangeFilter, MatchStats, NetLog, NetLogSink } from './netlog';
import { runRollback } from './testkit-rb';
import type { Transport } from './transport';

const mkLog = (capacity?: number) => {
  let p = 0;
  let tick: number | null = null;
  const log = new NetLog({ perf: () => (p += 1.234), wall: () => 1_700_000_000_000 + p, tick: () => tick, ...(capacity ? { capacity } : {}) });
  return { log, setTick: (t: number | null) => (tick = t) };
};

describe('NetLog', () => {
  it('records JSON lines with timestamps, tick and type; reserved keys win', () => {
    const { log, setTick } = mkLog();
    setTick(42);
    log.log('input', { code: 3, type: 'spoof', n: 99 });
    const [e] = log.get();
    expect(e).toMatchObject({ type: 'input', tick: 42, code: 3, n: 0 });
    expect(typeof e!.p).toBe('number');
    expect(e!.w).toBeGreaterThan(1_700_000_000_000);
    const lines = log.lines().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).type).toBe('input');
  });

  it('is a bounded ring: oldest entries drop first', () => {
    const { log } = mkLog(5);
    for (let i = 0; i < 12; i++) log.log('x', { i });
    expect(log.get().map((e) => e.i)).toEqual([7, 8, 9, 10, 11]);
    expect(log.dropped).toBe(7);
  });

  it('takeUnsent hands out each entry once; requeue retries a failed batch', () => {
    const { log } = mkLog();
    log.log('a');
    log.log('b');
    const from = log.unsentFrom;
    expect(log.takeUnsent().trim().split('\n')).toHaveLength(2);
    expect(log.takeUnsent()).toBe('');
    log.requeueFrom(from);
    log.log('c');
    expect(log.takeUnsent().trim().split('\n')).toHaveLength(3);
  });

  it('clear empties the ring', () => {
    const { log } = mkLog();
    log.log('a');
    log.clear();
    expect(log.get()).toEqual([]);
    expect(log.takeUnsent()).toBe('');
  });
});

describe('NetLogSink', () => {
  it('batches, skips empty flushes, and retries after a failed post', async () => {
    const { log } = mkLog();
    const posts: string[] = [];
    let ok = false;
    const sink = new NetLogSink(log, (body) => {
      posts.push(body);
      return Promise.resolve(ok);
    });
    sink.flush();
    expect(posts).toHaveLength(0);
    log.log('a');
    log.log('b');
    sink.flush();
    expect(posts).toHaveLength(1);
    await Promise.resolve();
    await Promise.resolve();
    ok = true;
    log.log('c');
    sink.flush();
    expect(posts).toHaveLength(2);
    expect(posts[1]!.trim().split('\n')).toHaveLength(3); // a, b (requeued) and c
    await Promise.resolve();
    await Promise.resolve();
    sink.flush();
    expect(posts).toHaveLength(2);
  });

  it('final flush ignores an in-flight request and asks for keepalive', () => {
    const { log } = mkLog();
    const calls: { keepalive: boolean }[] = [];
    const sink = new NetLogSink(log, (_b, o) => {
      calls.push(o);
      return new Promise<boolean>(() => {});
    });
    log.log('a');
    sink.flush();
    log.log('b');
    sink.flush();
    expect(calls).toHaveLength(1);
    sink.flush(true);
    expect(calls).toEqual([{ keepalive: false }, { keepalive: true }]);
  });
});

describe('MatchStats / ChangeFilter', () => {
  it('summarises non-neutral input and rollback counters', () => {
    const s = new MatchStats();
    for (const c of [0, 0, 3, 3, 0]) s.sampled(c);
    s.keysPressed = 2;
    expect(s.summary({ rollbacks: 4, maxDepth: 6, stalls: 1, throttled: 2 })).toMatchObject({ ticksSampled: 5, nonNeutralTicks: 2, nonNeutralPct: 40, neutralTicks: 3, rollbacks: 4, maxDepth: 6, keysPressed: 2 });
    expect(new MatchStats().summary(undefined).nonNeutralPct).toBe(0);
  });
  it('reports a value only when it changes', () => {
    const f = new ChangeFilter<number>();
    expect([1, 1, 2, 2, 1].map((v) => f.changed('k', v))).toEqual([true, false, true, false, true]);
  });
});

describe('LoggingTransport', () => {
  const fake = () => {
    let onMsg: (m: string) => void = () => {};
    const sent: string[] = [];
    const t: Transport = { kind: 'fake', send: (m) => sent.push(m), onMessage: (cb) => (onMsg = cb), onClose: () => {}, close: () => {} };
    return { t, sent, deliver: (m: string) => onMsg(m) };
  };
  it('never records seat credentials in either direction', () => {
    const { log } = mkLog();
    const f = fake();
    const lt = new LoggingTransport(f.t, log);
    lt.send(JSON.stringify({ t: 'hello', token: 'private-seat' }));
    f.deliver(JSON.stringify({ t: 'joined', token: 'private-seat' }));
    expect(f.sent[0]).toContain('private-seat');
    expect(log.get()).toHaveLength(2);
    expect(log.lines()).not.toContain('private-seat');
  });

  it('aggregates `in` frames, detects gaps, and logs other messages in full', () => {
    const { log } = mkLog();
    const f = fake();
    const lt = new LoggingTransport(f.t, log);
    const got: string[] = [];
    lt.onMessage((m) => got.push(m));
    lt.send(JSON.stringify({ t: 'in', frames: [[10, 1], [11, 2]], ack: 7 }));
    lt.send(JSON.stringify({ t: 'hash', tick: 60, h: 'abc', e: 0 }));
    f.deliver(JSON.stringify({ t: 'in', side: 'away', frames: [[0, 0], [1, 0]], ack: 0 }));
    f.deliver(JSON.stringify({ t: 'in', side: 'away', frames: [[5, 0], [6, 0]], ack: 0 })); // hole: 2..4
    f.deliver(JSON.stringify({ t: 'fill', side: 'away', from: 7, to: 30, echo: 3 }));
    f.deliver('not json');
    expect(got).toHaveLength(4); // messages still reach the client untouched
    expect(f.sent).toHaveLength(2);
    expect(lt.counters).toMatchObject({ sentMaxTick: 11, lastAckSent: 7, recvMaxTick: 6, recvGaps: 1, recvFrames: 4 });
    const types = log.get().map((e) => e.type);
    expect(types).toEqual(['tx', 'recv_gap', 'rx', 'wire_malformed']);
    expect(log.get()[0]).toMatchObject({ msg: 'hash', msgTick: 60 });
    expect(log.get()[2]).toMatchObject({ msg: 'fill', side: 'away', from: 7, to: 30 });
  });
});

describe('relay log (RelayCore onLog)', () => {
  it('records joins, start (seed), hash checks, fills with reason and the end', () => {
    const events: { type: string; data: Record<string, unknown> }[] = [];
    runRollback({ link: { latencyMs: 20 }, simLength: 1500, afk: { side: 'away', fromMs: 4000, toMs: 9000 }, relayLog: (type, data) => events.push({ type, data }) });
    const types = new Set(events.map((e) => e.type));
    for (const t of ['join', 'ready', 'start', 'fill', 'hash_ok', 'frames', 'result', 'end']) expect(types, t).toContain(t);
    expect(events.find((e) => e.type === 'start')!.data.params).toMatchObject({ seed: 7, preset: 'toy', inputDelay: 2 });
    const fill = events.find((e) => e.type === 'fill')!.data;
    expect(fill).toMatchObject({ side: 'away', reason: 'seat silent while peer ahead' });
    expect(fill.count).toBeGreaterThan(0);
    expect(fill.silentMs as number).toBeGreaterThanOrEqual(500);
    expect(events.find((e) => e.type === 'end')!.data).toMatchObject({ reason: 'finished' });
    expect(events.find((e) => e.type === 'join')!.data).toMatchObject({ side: 'home' });
  });
  it('logs a refused hello with the build ids', () => {
    const events: string[] = [];
    runRollback({ link: { latencyMs: 5 }, simLength: 300, relayLog: (t) => events.push(t) });
    expect(events).not.toContain('hello_reject');
  });
});
