import { describe, expect, it } from 'vitest';
import { runCoreMatch } from './rollback-core-run';
import { runGrid } from './rollback-grid';
import { recordTrace } from './rollback-model';

describe('real rollback core on the real sim', () => {
  const trace = recordTrace(1);

  it.each([
    ['no latency', 0, 0, 0],
    ['rtt 80 jitter 20 loss 2%', 80, 20, 0.02],
    ['rtt 150 jitter 50 loss 5%', 150, 50, 0.05],
    ['rtt 250 jitter 50 loss 5% (touches the window)', 250, 50, 0.05],
  ])('oracle (zero-lag replay of the relay log): %s', (_n, rtt, jitter, loss) => {
    const r = runCoreMatch({ trace, rttMs: rtt, jitterMs: jitter, loss });
    expect(r.oracle, `home ${r.peers.home.finalHash} away ${r.peers.away.finalHash} truth ${r.zeroLagHash}`).toBe(true);
    expect(r.desyncs).toBe(0);
    expect(r.ticks).toBeGreaterThanOrEqual(5400);
    expect(r.maxDepth).toBeLessThanOrEqual(8);
    if (rtt === 0) expect(r.correctionsPerMin).toBe(0);
    else expect(r.correctionsPerMin).toBeGreaterThan(50);
  }, 30_000);

  it('rewinds measured by the sim wrapper match the core\'s own rollback count', () => {
    const r = runCoreMatch({ trace, rttMs: 150, jitterMs: 20, loss: 0.02 });
    const measured = r.peers.home.stats.corrections + r.peers.away.stats.corrections;
    expect(r.coreRollbacks).toBeGreaterThan(100);
    expect(measured).toBeLessThanOrEqual(r.coreRollbacks!);
    expect(measured).toBeGreaterThanOrEqual(r.coreRollbacks! * 0.95);
  }, 30_000);

  it('over a WebSocket-like stream, loss costs stalls but the oracle still holds', () => {
    const udp = runCoreMatch({ trace, rttMs: 250, jitterMs: 50, loss: 0.05 });
    const ws = runCoreMatch({ trace, rttMs: 250, jitterMs: 50, loss: 0.05, transport: 'tcp' });
    expect(ws.oracle).toBe(true);
    expect(ws.desyncs).toBe(0);
    expect(ws.stallPct).toBeGreaterThan(udp.stallPct + 5);
  }, 60_000);

  it('is deterministic', () => {
    const a = runCoreMatch({ trace, rttMs: 120, jitterMs: 30, loss: 0.02 });
    expect(runCoreMatch({ trace, rttMs: 120, jitterMs: 30, loss: 0.02 })).toEqual(a);
  }, 30_000);

  it('reports the carried ball as the dominant visible correction', () => {
    const r = runCoreMatch({ trace, rttMs: 150, jitterMs: 20, loss: 0.02 });
    expect(r.carriedBallVisiblePerMin).toBeGreaterThan(r.visiblePerMin * 0.4);
    expect(r.visiblePerMin).toBeGreaterThanOrEqual(r.carriedBallVisiblePerMin);
  }, 30_000);

  it('plugs into the grid and renders the neutral-fill column', () => {
    const cells = runGrid({ rtts: [30, 150], jitters: [0], losses: [0, 0.02], matches: 1, runMatch: runCoreMatch });
    expect(cells).toHaveLength(4);
    expect(cells.every((c) => c.oracleFailures === 0 && c.desyncs === 0)).toBe(true);
  }, 60_000);
});
