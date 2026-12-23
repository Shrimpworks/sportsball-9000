// Grid runner for the lead's REAL rollback core (Worker D): src/net/rollback.ts through RollbackClient,
// the rollback-mode RelayCore and the testkit-rb driver, on the real MatchSim. Nothing in the core is
// touched. Visible corrections are measured by a MatchSim subclass: a `load()` that rewinds the tick is
// a rollback, and once `step()` has replayed back to the tick it was at, the positions before and after
// are compared (athletes split into the two human-controlled and the eight AI, plus the ball).
//
// Network mapping: the relay sits between the players, so a peer round trip crosses four hops.
// RTT r  =>  latencyMs r/4 per hop; jitter j  =>  +-j/2 per hop (about +-j end to end);
// loss p  =>  p/2 per hop (about p end to end). Links are unordered (ordered: false).

import { PRESETS } from '../game/config';
import { hashMatchState } from '../game/match';
import type { MatchState, Team } from '../game/types';
import { MatchSim } from './match-sim';
import { decodeIntent, TICK_MS, type MatchParams } from './protocol';
import { buildReport, VISIBLE_UNITS, type MatchReport, type PeerReport, type PeerStats, type RollbackScenario, type Trace } from './rollback-model';
import { VirtualNet } from './loopback';
import { RelayCore } from './relay-core';
import { RollbackClient } from './rollback-client';
import { SIM_VERSION } from './testkit';
import { runRollback } from './testkit-rb';
import { createUdpLink } from './udp-link';
import type { LockstepSim } from './sim';
import type { Intent } from '../game/types';
import type { EndStats } from './udp-link';

type Snap = { ids: number[]; pos: { x: number; y: number }[]; ball: { x: number; y: number }; carried: boolean; humans: Set<number>; tick: number };

const snap = (s: MatchState): Snap => ({
  ids: s.athletes.map((a) => a.id),
  pos: s.athletes.map((a) => ({ x: a.position.x, y: a.position.y })),
  ball: { x: s.ball.position.x, y: s.ball.position.y },
  carried: s.ball.carrierId !== null,
  humans: new Set([s.controlledId.home ?? -1, s.controlledId.away ?? -1]),
  tick: s.tick,
});

/** The lead's MatchSim plus rewind measurement. */
export class MeasuringSim extends MatchSim {
  readonly corrections: { depth: number; human: number; ai: number; ball: number; carried: boolean }[] = [];
  private pending: { before: Snap; target: number; depth: number } | null = null;

  override load(saved: unknown): void {
    const fromTick = (saved as MatchState).tick;
    if (!this.pending && fromTick < this.state.tick) {
      this.pending = { before: snap(this.state), target: this.state.tick, depth: this.state.tick - fromTick };
    }
    super.load(saved);
  }

  override step(home: Parameters<MatchSim['step']>[0], away: Parameters<MatchSim['step']>[1]): void {
    super.step(home, away);
    const p = this.pending;
    if (p && this.state.tick >= p.target) {
      this.pending = null;
      let human = 0;
      let ai = 0;
      const after = this.state.athletes;
      for (let i = 0; i < p.before.ids.length; i += 1) {
        const a = p.before.pos[i]!;
        const b = after[i]!.position;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (p.before.humans.has(p.before.ids[i]!)) human = Math.max(human, d);
        else ai = Math.max(ai, d);
      }
      const ball = Math.hypot(p.before.ball.x - this.state.ball.position.x, p.before.ball.y - this.state.ball.position.y);
      this.corrections.push({ depth: p.depth, human, ai, ball, carried: p.before.carried });
    }
  }
}

const emptyStats = (): PeerStats => ({
  corrections: 0, visible: 0, ballVisible: 0, aiVisible: 0, humanVisible: 0, actionCorrections: 0, actionVisible: 0, carriedBallVisible: 0,
  maxDepth: 0, depthSum: 0, displacements: [], stallTicks: 0, predictedTicks: 0, desyncs: [],
});

function peerStats(sim: MeasuringSim, rbMax: number, stalledSlots: number, predicted: number): PeerStats {
  const s = emptyStats();
  for (const c of sim.corrections) {
    s.corrections += 1;
    s.depthSum += c.depth;
    s.maxDepth = Math.max(s.maxDepth, c.depth);
    const worst = Math.max(c.human, c.ai, c.ball);
    s.displacements.push(worst);
    if (worst >= VISIBLE_UNITS) s.visible += 1;
    if (c.ball >= VISIBLE_UNITS) {
      s.ballVisible += 1;
      if (c.carried) s.carriedBallVisible += 1;
    }
    if (c.ai >= VISIBLE_UNITS) s.aiVisible += 1;
    if (c.human >= VISIBLE_UNITS) s.humanVisible += 1;
  }
  s.maxDepth = Math.max(s.maxDepth, rbMax);
  s.stallTicks = stalledSlots;
  s.predictedTicks = predicted;
  return s;
}

const linkStats = (e: { sent: number; bytes: number }): EndStats => ({ sent: e.sent, bytesSent: e.bytes, received: 0, bytesReceived: 0, lost: 0, duplicated: 0, reordered: 0 });

type CoreRun = {
  home: RollbackClient;
  away: RollbackClient;
  relay: RelayCore;
  bytes: Record<Team, { sent: number; bytes: number }>;
  oracleHash: () => string;
};

const fromTestkit = (r: ReturnType<typeof runRollback>): CoreRun => {
  const end = (side: Team) => r.links[side].a as unknown as { sent: number; bytes: number };
  return { home: r.home, away: r.away, relay: r.relay, bytes: { home: end('home'), away: end('away') }, oracleHash: r.oracleHash };
};

/**
 * The testkit-rb driver loop with one change: links come from udp-link.ts in stream mode, so loss
 * becomes retransmission delay and head-of-line blocking, as on a WebSocket. (loopback.ts's
 * `ordered` option only stops reordering; it still drops lost messages outright.)
 */
function driveOverStream(
  sc: RollbackScenario,
  seed: number,
  delay: number,
  params: Pick<MatchParams, 'preset' | 'difficulty'>,
  createSim: (p: MatchParams) => LockstepSim,
  sample: (side: Team) => Intent,
): CoreRun {
  const net = new VirtualNet();
  const full: MatchParams = { seed, inputDelay: delay, ...params };
  const relay = new RelayCore({ now: net.now, simVersion: SIM_VERSION, roomCode: 'ABCDE', makeParams: () => full, mode: 'rollback' });
  const opts = (n: number) => ({ latencyMs: sc.rttMs / 4, jitterMs: sc.jitterMs / 2, lossRate: sc.loss / 2, mode: 'stream' as const, seed: (sc.seed ?? 1) * 10 + n });
  const links = { home: createUdpLink(net, opts(1)), away: createUdpLink(net, opts(2)) };
  const mk = (side: Team): RollbackClient =>
    new RollbackClient({
      transport: links[side].a,
      now: net.now,
      room: 'ABCDE',
      token: `tok-${side}`,
      simVersion: SIM_VERSION,
      createSim,
      sample: () => sample(side),
      ...(sc.window !== undefined ? { window: sc.window } : {}),
    });
  relay.connect(links.home.b);
  relay.connect(links.away.b);
  const home = mk('home');
  const away = mk('away');
  net.advanceTo(1);
  home.ready();
  away.ready();
  const acc = { home: 0, away: 0 };
  const STEP = 4;
  let t = 1;
  while (t < 160_000) {
    t += STEP;
    net.advanceTo(t);
    relay.process();
    for (const side of ['home', 'away'] as const) {
      const c = side === 'home' ? home : away;
      c.pump();
      acc[side] += STEP;
      while (acc[side] >= TICK_MS) {
        acc[side] -= TICK_MS;
        c.step();
      }
    }
    const done = (c: RollbackClient) => c.state === 'finished' || c.state === 'ended';
    if (done(home) && done(away) && relay.phase !== 'playing') break;
  }
  const bytes = (side: Team) => ({ sent: links[side].a.stats.sent, bytes: links[side].a.stats.bytesSent });
  return {
    home,
    away,
    relay,
    bytes: { home: bytes('home'), away: bytes('away') },
    oracleHash: () => {
      const sim = createSim(full);
      for (const [h, a] of relay.authoritativeLog()) {
        if (sim.finished) break;
        sim.step(decodeIntent(h), decodeIntent(a));
      }
      return sim.hash();
    },
  };
}

/** Real core, real relay, real sim, over unordered lossy links. Returns the same report as the reference runner. */
export function runCoreMatch(sc: RollbackScenario): MatchReport {
  const trace: Trace = sc.trace;
  const delay = sc.delay ?? 2;
  const preset = PRESETS[trace.presetIndex % PRESETS.length]!;
  const sims: MeasuringSim[] = [];
  // Counter-based script: the i-th sample of a client is the input for tick i + delay.
  const calls: Record<Team, number> = { home: 0, away: 0 };
  const script = (_ms: number, side: Team) => decodeIntent((side === 'home' ? trace.home : trace.away)[calls[side]++ + delay] ?? 0);
  const createSim = (p: MatchParams): LockstepSim => {
    const sim = new MeasuringSim(p);
    sims.push(sim);
    return sim;
  };
  const params = { preset: preset.id, difficulty: { home: 'pro', away: 'pro' } } as const;
  const run: CoreRun =
    sc.transport === 'tcp'
      ? driveOverStream(sc, trace.seed, delay, params, createSim, (side) => script(0, side))
      : fromTestkit(
          runRollback({
            seed: trace.seed,
            inputDelay: delay,
            ...(sc.window !== undefined ? { window: sc.window } : {}),
            params,
            createSim,
            script,
            link: { latencyMs: sc.rttMs / 4, jitterMs: sc.jitterMs / 2, lossRate: sc.loss / 2, ordered: false, seed: sc.seed ?? 1 },
            maxMs: 160_000,
          }),
        );
  const homeSim = run.home.sim as MeasuringSim;
  const awaySim = run.away.sim as MeasuringSim;
  const truth = run.oracleHash();
  const rb = (c: RollbackClient) => c.rb!.stats;
  const slots = (c: RollbackClient) => rb(c).steps + c.stats.stalledSlots + c.stats.throttledSlots;
  const link = (side: Team): PeerReport['link'] => linkStats(side === 'home' ? run.bytes.home : run.bytes.away);
  const peers: Record<Team, PeerReport> = {
    home: { side: 'home', stats: peerStats(homeSim, rb(run.home).maxDepth, run.home.stats.stalledSlots, 0), finalHash: hashMatchState(homeSim.state), link: link('home') },
    away: { side: 'away', stats: peerStats(awaySim, rb(run.away).maxDepth, run.away.stats.stalledSlots, 0), finalHash: hashMatchState(awaySim.state), link: link('away') },
  };
  // Relay-arbitrated desyncs are not attributable to one side; attach them to home.
  for (let i = 0; i < run.relay.stats.desyncs; i += 1) peers.home.stats.desyncs.push(-1);
  const ticks = Math.min(homeSim.tick, awaySim.tick);
  void sims;
  // The relay may neutral-fill a late input, which changes the match; the oracle is therefore the
  // zero-lag replay of the relay's authoritative log (as in the lead's tests), not of my trace.
  const filled = run.relay.authoritativeLog().slice(0, ticks).filter((t) => t[2] !== 0).length;
  const report = buildReport({
    peers,
    simTicks: ticks,
    total: ticks,
    wallTicks: Math.max(slots(run.home), slots(run.away), 1),
    truth,
    hashChecks: Math.floor(ticks / 60),
  });
  report.neutralFilled = filled;
  report.coreRollbacks = rb(run.home).rollbacks + rb(run.away).rollbacks;
  report.oracle = report.oracle && homeSim.finished && awaySim.finished && homeSim.tick === awaySim.tick;
  return report;
}

export const TICK = TICK_MS;
