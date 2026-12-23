import { describe, expect, it } from 'vitest';
import { recordTrace, ReferencePeer, runRollbackMatch, type PeerFactory } from './rollback-model';
import { renderGrid, renderVsSpike, runGrid } from './rollback-grid';
import { VirtualNet } from './loopback';
import { createUdpLink } from './udp-link';

describe('udp-like link', () => {
  function pump(opts: Parameters<typeof createUdpLink>[1], n = 4000) {
    const net = new VirtualNet();
    const link = createUdpLink(net, opts);
    const got: { t: number; v: number }[] = [];
    link.b.onMessage((m) => got.push({ t: net.now(), v: Number(m) }));
    for (let i = 0; i < n; i += 1) {
      net.advanceTo(i * 5);
      link.a.send(String(i));
    }
    net.advanceTo(n * 5 + 5000);
    return { got, link };
  }

  it('drops about the configured share and counts bandwidth on both ends', () => {
    const { got, link } = pump({ latencyMs: 40, lossRate: 0.1, seed: 3 });
    const lost = link.a.stats.lost;
    expect(lost / 4000).toBeGreaterThan(0.08);
    expect(lost / 4000).toBeLessThan(0.12);
    expect(got.length).toBe(4000 - lost);
    expect(link.a.stats.sent).toBe(4000);
    expect(link.b.stats.received).toBe(got.length);
    expect(link.a.stats.bytesSent).toBeGreaterThan(0);
    expect(link.b.stats.bytesReceived).toBeLessThan(link.a.stats.bytesSent);
  });

  it('reorders with jitter, duplicates on request, and is reproducible from its seed', () => {
    const a = pump({ latencyMs: 20, jitterMs: 60, duplicateRate: 0.05, seed: 9 });
    expect(a.link.a.stats.reordered).toBeGreaterThan(0);
    expect(a.link.a.stats.duplicated).toBeGreaterThan(100);
    expect(a.got.length).toBe(4000 + a.link.a.stats.duplicated);
    expect(pump({ latencyMs: 20, jitterMs: 60, duplicateRate: 0.05, seed: 9 }).got).toEqual(a.got);
    expect(pump({ latencyMs: 20, jitterMs: 60, duplicateRate: 0.05, seed: 10 }).got).not.toEqual(a.got);
  });

  it('stream mode is reliable and in order, and loss shows up as delay', () => {
    const { got } = pump({ latencyMs: 40, jitterMs: 20, lossRate: 0.05, mode: 'stream', seed: 4 });
    expect(got.map((g) => g.v)).toEqual(Array.from({ length: 4000 }, (_, i) => i));
    const delays = got.map((g) => g.t - g.v * 5);
    expect(Math.max(...delays)).toBeGreaterThan(80); // someone waited out a retransmit
  });

  it('one-sided jitter never makes a datagram faster than the base latency', () => {
    const { got } = pump({ latencyMs: 40, jitterMs: 30, seed: 6 });
    expect(Math.min(...got.map((g) => g.t - g.v * 5))).toBeGreaterThanOrEqual(40);
  });
});

describe('rollback reference peer on the real two-human sim', () => {
  const trace = recordTrace(1);

  it('records a full human-like trace for both slots', () => {
    expect(trace.ticks).toBeGreaterThanOrEqual(5400);
    expect(trace.home.length).toBe(trace.ticks);
    expect(trace.away.length).toBe(trace.ticks);
    expect(trace.home.filter((c) => (c & 0x0f) !== 0).length).toBeGreaterThan(trace.ticks / 2);
    expect(trace.home.some((c) => (c & 0x30) !== 0)).toBe(true);
  });

  // The oracle: once every input has arrived, a rollback client equals a zero-lag run.
  it.each([
    ['zero latency', 0, 0, 0],
    ['rtt 80 jitter 20 loss 2%', 80, 20, 0.02],
    ['rtt 150 jitter 50 loss 5%', 150, 50, 0.05],
    ['rtt 250 jitter 50 loss 5% (stalls past the window)', 250, 50, 0.05],
  ])('oracle: %s', (_name, rtt, jitter, loss) => {
    const r = runRollbackMatch({ trace, rttMs: rtt, jitterMs: jitter, loss });
    expect(r.oracle, `home ${r.peers.home.finalHash} away ${r.peers.away.finalHash} truth ${r.zeroLagHash}`).toBe(true);
    expect(r.desyncs).toBe(0);
    expect(r.hashChecks).toBeGreaterThanOrEqual(85);
    if (rtt >= 80) expect(r.correctionsPerMin).toBeGreaterThan(50);
  }, 30_000);

  it('survives heavy loss and duplication through redundancy and acks', () => {
    const r = runRollbackMatch({ trace, rttMs: 100, jitterMs: 30, loss: 0.3, duplicate: 0.2 });
    expect(r.oracle).toBe(true);
    expect(r.desyncs).toBe(0);
  }, 30_000);

  it('is deterministic', () => {
    const a = runRollbackMatch({ trace, rttMs: 120, jitterMs: 30, loss: 0.02 });
    const b = runRollbackMatch({ trace, rttMs: 120, jitterMs: 30, loss: 0.02 });
    expect(b).toEqual(a);
  }, 30_000);

  it('a window of 8 predicted ticks is enforced: very high RTT stalls instead of predicting further', () => {
    const r = runRollbackMatch({ trace, rttMs: 500, jitterMs: 0, loss: 0 });
    expect(r.stallPct).toBeGreaterThan(20);
    expect(r.maxDepth).toBeLessThanOrEqual(8);
    expect(r.oracle).toBe(true);
  }, 30_000);

  it('a TCP-like transport stalls more than UDP-like at the same loss', () => {
    const udp = runRollbackMatch({ trace, rttMs: 150, jitterMs: 20, loss: 0.02 });
    const tcp = runRollbackMatch({ trace, rttMs: 150, jitterMs: 20, loss: 0.02, transport: 'tcp' });
    expect(tcp.stallPct).toBeGreaterThan(udp.stallPct);
    expect(tcp.oracle).toBe(true);
  }, 30_000);

  it('the hash exchange catches a diverged peer, and the oracle fails', () => {
    const corrupting: PeerFactory = (o) => {
      const p = new ReferencePeer(o);
      if (o.side !== 'home') return p;
      const wall = p.wall.bind(p);
      p.wall = () => {
        wall();
        // A peer whose sim has genuinely diverged keeps diverging; a one-off nudge would be healed by the next rollback.
        if (p.tick >= 1500) p.state.stats.looseTicks += 1;
      };
      return p;
    };
    const r = runRollbackMatch({ trace, rttMs: 80, jitterMs: 20, loss: 0.02, createPeer: corrupting });
    expect(r.desyncs).toBeGreaterThan(0);
    expect(r.oracle).toBe(false);
  }, 30_000);
});

describe('grid', () => {
  it('runs cells, reports every metric and renders the spike comparison', () => {
    const cells = runGrid({ rtts: [30, 80], jitters: [0, 20], losses: [0, 0.02], matches: 1 });
    expect(cells).toHaveLength(8);
    expect(cells.every((c) => c.oracleFailures === 0 && c.desyncs === 0)).toBe(true);
    const md = renderGrid(cells);
    expect(md).toContain('visible/min excl. carried ball');
    expect(renderVsSpike(cells)).toContain('80 / 20 / 2%');
    const c = cells.find((x) => x.rttMs === 30 && x.jitterMs === 0 && x.loss === 0)!;
    expect(c.correctionsPerMin).toBeLessThan(5);
  }, 60_000);
});
