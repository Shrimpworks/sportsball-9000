// Scenario grid over RTT x jitter x loss for rollback peers (Worker D). Ports the netcode spike's
// experiment (analysis/netcode/lag.ts) onto the event-driven runner in rollback-model.ts and the real
// two-human sim, and renders the table next to the spike's published numbers.

import { recordTrace, runRollbackMatch, type MatchReport, type PeerFactory, type RollbackScenario, type Trace } from './rollback-model';

export type GridOptions = {
  rtts: readonly number[];
  jitters: readonly number[];
  losses: readonly number[];
  /** Matches (traces) per cell. */
  matches: number;
  transport?: 'udp' | 'tcp';
  delay?: number;
  window?: number;
  createPeer?: PeerFactory;
  /** Replace the match runner (for example `runCoreMatch` to measure the real core). */
  runMatch?: (sc: RollbackScenario) => MatchReport;
  onCell?: (done: number, total: number) => void;
};

export const FULL_GRID = { rtts: [30, 80, 150, 250], jitters: [0, 20, 50], losses: [0, 0.02, 0.05] } as const;
export const QUICK_GRID = { rtts: [30, 150], jitters: [0, 50], losses: [0, 0.05] } as const;

export type CellResult = {
  rttMs: number;
  jitterMs: number;
  loss: number;
  matches: number;
  /** Means over matches. */
  correctionsPerMin: number;
  visiblePerMin: number;
  /** Visible per minute excluding the ball while it is carried (the carried ball swings with the carrier's facing). */
  visibleExCarriedPerMin: number;
  ballVisiblePerMin: number;
  carriedBallVisiblePerMin: number;
  aiVisiblePerMin: number;
  actionVisiblePerMin: number;
  p50: number;
  p95: number;
  maxDisplacement: number;
  maxDepth: number;
  meanDepth: number;
  stallPct: number;
  desyncs: number;
  oracleFailures: number;
  /** Mean ticks per match where the relay neutral-filled a late input (real-core runs). */
  neutralFilled: number;
  bytesPerSec: number;
  hashChecks: number;
};

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function aggregate(rtt: number, jitter: number, loss: number, rs: readonly MatchReport[]): CellResult {
  const m = (f: (r: MatchReport) => number): number => mean(rs.map(f));
  return {
    rttMs: rtt,
    jitterMs: jitter,
    loss,
    matches: rs.length,
    correctionsPerMin: m((r) => r.correctionsPerMin),
    visiblePerMin: m((r) => r.visiblePerMin),
    visibleExCarriedPerMin: m((r) => Math.max(0, r.visiblePerMin - r.carriedBallVisiblePerMin)),
    ballVisiblePerMin: m((r) => r.ballVisiblePerMin),
    carriedBallVisiblePerMin: m((r) => r.carriedBallVisiblePerMin),
    aiVisiblePerMin: m((r) => r.aiVisiblePerMin),
    actionVisiblePerMin: m((r) => r.actionVisiblePerMin),
    p50: m((r) => r.p50),
    p95: m((r) => r.p95),
    maxDisplacement: Math.max(...rs.map((r) => r.maxDisplacement)),
    maxDepth: Math.max(...rs.map((r) => r.maxDepth)),
    meanDepth: m((r) => r.meanDepth),
    stallPct: m((r) => r.stallPct),
    desyncs: rs.reduce((a, r) => a + r.desyncs, 0),
    oracleFailures: rs.filter((r) => !r.oracle).length,
    neutralFilled: m((r) => r.neutralFilled ?? 0),
    bytesPerSec: m((r) => r.bytesPerSec),
    hashChecks: rs.reduce((a, r) => a + r.hashChecks, 0),
  };
}

export function runGrid(o: GridOptions, traces?: readonly Trace[]): CellResult[] {
  const ts = traces ?? Array.from({ length: o.matches }, (_, i) => recordTrace(i + 1, i % 2));
  const cells: CellResult[] = [];
  const total = o.rtts.length * o.jitters.length * o.losses.length;
  for (const rtt of o.rtts) {
    for (const jitter of o.jitters) {
      for (const loss of o.losses) {
        const reports = ts.map((trace, i) =>
          (o.runMatch ?? runRollbackMatch)({
            trace,
            rttMs: rtt,
            jitterMs: jitter,
            loss,
            seed: 100 + i,
            ...(o.transport ? { transport: o.transport } : {}),
            ...(o.delay !== undefined ? { delay: o.delay } : {}),
            ...(o.window !== undefined ? { window: o.window } : {}),
            ...(o.createPeer ? { createPeer: o.createPeer } : {}),
          }),
        );
        cells.push(aggregate(rtt, jitter, loss, reports));
        o.onCell?.(cells.length, total);
      }
    }
  }
  return cells;
}

/** The spike's published UDP-like rollback numbers (delay 2, window 8). */
export const SPIKE: { rtt: number; jitter: number; loss: number; corr: number; visible: number; ai: number; p95: number; max: number; beyondPct: number }[] = [
  { rtt: 30, jitter: 0, loss: 0, corr: 1, visible: 0, ai: 0, p95: 0.4, max: 0.4, beyondPct: 0 },
  { rtt: 80, jitter: 20, loss: 0.02, corr: 435, visible: 20, ai: 0, p95: 6, max: 33, beyondPct: 0 },
  { rtt: 150, jitter: 20, loss: 0.02, corr: 434, visible: 35, ai: 1.8, p95: 12.5, max: 53, beyondPct: 0 },
  { rtt: 150, jitter: 50, loss: 0.05, corr: 420, visible: 89, ai: 10, p95: 15, max: 63, beyondPct: 0 },
  { rtt: 250, jitter: 20, loss: 0.02, corr: 434, visible: 229, ai: 35, p95: 21, max: 94, beyondPct: 0 },
  { rtt: 250, jitter: 50, loss: 0.05, corr: 419, visible: 256, ai: 44, p95: 25, max: 99, beyondPct: 0.4 },
];

const f0 = (v: number): string => v.toFixed(0);
const f1 = (v: number): string => v.toFixed(1);
const pct = (loss: number): string => `${Math.round(loss * 100)}%`;
function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (c: readonly string[]) => `| ${c.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

export function renderGrid(cells: readonly CellResult[], title = 'Rollback grid'): string {
  const out: string[] = [`### ${title}`, ''];
  out.push(
    table(
      ['RTT / jitter / loss', 'corrections/min', 'visible/min', 'visible/min excl. carried ball', 'carried-ball visible/min', 'AI visible/min', 'p50 / p95 / max (units)', 'max depth', 'ticks beyond window', 'neutral-filled ticks', 'desyncs', 'oracle', 'B/s per client'],
      cells.map((c) => [
        `${c.rttMs} / ${c.jitterMs} / ${pct(c.loss)}`,
        f0(c.correctionsPerMin),
        f1(c.visiblePerMin),
        f1(c.visibleExCarriedPerMin),
        f1(c.carriedBallVisiblePerMin),
        f1(c.aiVisiblePerMin),
        `${f1(c.p50)} / ${f1(c.p95)} / ${f0(c.maxDisplacement)}`,
        String(c.maxDepth),
        `${c.stallPct.toFixed(1)}%`,
        f1(c.neutralFilled),
        String(c.desyncs),
        c.oracleFailures === 0 ? `pass ${c.matches}/${c.matches}` : `**FAIL ${c.matches - c.oracleFailures}/${c.matches}**`,
        f0(c.bytesPerSec),
      ]),
    ),
  );
  out.push('');
  return out.join('\n');
}

/** Cells that match the spike's table rows, side by side. */
export function renderVsSpike(cells: readonly CellResult[]): string {
  const rows: string[][] = [];
  for (const s of SPIKE) {
    const c = cells.find((x) => x.rttMs === s.rtt && x.jitterMs === s.jitter && Math.abs(x.loss - s.loss) < 1e-9);
    if (!c) continue;
    rows.push([
      `${s.rtt} / ${s.jitter} / ${pct(s.loss)}`,
      `${s.corr} vs ${f0(c.correctionsPerMin)}`,
      `${s.visible} vs ${f1(c.visiblePerMin)} (${f1(c.visibleExCarriedPerMin)})`,
      `${s.ai} vs ${f1(c.aiVisiblePerMin)}`,
      `${s.p95} vs ${f1(c.p95)}`,
      `${s.max} vs ${f0(c.maxDisplacement)}`,
      `${s.beyondPct}% vs ${c.stallPct.toFixed(1)}%`,
    ]);
  }
  return [
    '### This harness vs the spike (section 2.3)',
    '',
    'Each cell is `spike vs this harness`. Visible shows the total and, in brackets, the total without the carried ball.',
    '',
    table(['RTT / jitter / loss', 'corrections/min', 'visible/min', 'AI visible/min', 'p95 correction', 'max correction', 'ticks beyond window'], rows),
    '',
  ].join('\n');
}
