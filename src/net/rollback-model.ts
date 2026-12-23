// Rollback test model and scenario runner (Worker D). A reference GGPO-style peer following the
// netcode spike's plan (local input delay d, remote predicted by repeating move and sprint and never
// repeating an action, per-tick save ring, rollback and replay on a mismatch, stall only when more
// than `window` predicted ticks are outstanding, redundant tick-numbered input frames with acks over
// an unordered lossy link) running the REAL two-human sim, plus the harness around it: human-like
// input traces, an event-driven two-peer runner on virtual time, and per-match metrics.
//
// The runner talks to peers through `RollbackPeerLike`, so the lead's src/net/rollback.ts can be
// plugged in with a small adapter and measured by the same grid and oracle.

import { buildCpuIntents } from '../game/ai';
import { PRESETS } from '../game/config';
import { createMatch, hashMatchState, stepMatch } from '../game/match';
import type { Intent, MatchState, Team } from '../game/types';
import { VirtualNet } from './loopback';
import { decodeIntent, dirIndex, encodeIntent, NEUTRAL_CODE, TICK_MS } from './protocol';
import type { Transport } from './transport';
import { createUdpLink, type EndStats, type UdpLinkOptions } from './udp-link';
import { createRng } from '../game/rng';

const HUMANS: readonly Team[] = ['home', 'away'];
const IDLE: Intent = { move: { x: 0, y: 0 } };
/** Direction bits plus sprint; the action bits (4-5) are dropped when predicting. */
const PREDICT_MASK = 0x4f;
/** Position change (units, about one athlete radius) at which a correction is visible. */
export const VISIBLE_UNITS = 6;

export const newMatchState = (seed: number, presetIndex = 0): MatchState =>
  createMatch(PRESETS[presetIndex % PRESETS.length]!, { seed, humans: HUMANS, difficulty: { home: 'pro', away: 'pro' } });

/** One tick of the two-human match from the two players' input codes. */
export function stepCodes(state: MatchState, homeCode: number, awayCode: number): void {
  const cpu = buildCpuIntents(state, { humans: HUMANS });
  stepMatch(state, { home: decodeIntent(homeCode), away: decodeIntent(awayCode) }, cpu);
}

// ---- input traces ---------------------------------------------------------------------------

export type Trace = { home: number[]; away: number[]; ticks: number; seed: number; presetIndex: number };

/**
 * Human-like inputs for both slots: the AI's decisions for the two controlled athletes (recorded
 * from an AI-driven match), passed through a "keyboard human" with a 9-tick (150 ms) reaction
 * lag, 8-way directions held 6 to 24 ticks, and delayed action taps. Returned as protocol codes.
 */
export function recordTrace(seed: number, presetIndex = 0): Trace {
  const s = newMatchState(seed, presetIndex);
  const rawH: Intent[] = [];
  const rawA: Intent[] = [];
  while (s.phase !== 'finished' && rawH.length < 20000) {
    const cpu = buildCpuIntents(s, { controlHome: true });
    const h = cpu.get(s.controlledId.home ?? -1) ?? IDLE;
    const a = cpu.get(s.controlledId.away ?? -1) ?? IDLE;
    rawH.push(h);
    rawA.push(a);
    stepMatch(s, { home: h, away: a }, cpu);
  }
  const rnd = createRng(seed * 77 + 1);
  return { home: humanize(rawH, rnd), away: humanize(rawA, rnd), ticks: rawH.length, seed, presetIndex };
}

function humanize(raw: readonly Intent[], rnd: () => number): number[] {
  const LAG = 9;
  const out: number[] = [];
  let held = 0;
  let lastChange = -100;
  let hold = 10;
  for (let t = 0; t < raw.length; t += 1) {
    const src = raw[Math.max(0, t - LAG)]!;
    const want = dirIndex(src.move);
    if (want !== held && t - lastChange >= hold) {
      held = want;
      lastChange = t;
      hold = 6 + Math.floor(rnd() * 19);
    }
    const intent: Intent = { move: decodeIntent(held).move, sprint: src.sprint === true };
    if (src.action) intent.action = src.action;
    out.push(encodeIntent(intent));
  }
  return out;
}

/** Zero-lag truth: one sim fed both players' true inputs. */
export function zeroLagHash(trace: Trace): string {
  const s = newMatchState(trace.seed, trace.presetIndex);
  for (let t = 0; t < trace.ticks; t += 1) stepCodes(s, trace.home[t]!, trace.away[t]!);
  return hashMatchState(s);
}

// ---- peer interface and reference implementation --------------------------------------------

export type PeerStats = {
  corrections: number;
  visible: number;
  ballVisible: number;
  aiVisible: number;
  humanVisible: number;
  /** Corrections caused by a late or mispredicted ACTION (pass, shot, check, switch) vs direction/sprint only. */
  actionCorrections: number;
  actionVisible: number;
  /** Visible ball corrections while the ball was carried (it swings with the carrier's facing). */
  carriedBallVisible: number;
  /** Largest and total number of ticks replayed by corrections. */
  maxDepth: number;
  depthSum: number;
  /** Largest position change per correction (units). */
  displacements: number[];
  /** Wall ticks where the peer could not advance (more than `window` predicted ticks outstanding). */
  stallTicks: number;
  /** Sim ticks simulated with a predicted remote input at the time. */
  predictedTicks: number;
  /** Hash exchanges where the two peers disagreed on a confirmed tick. */
  desyncs: number[];
};

export interface RollbackPeerLike {
  /** Next sim tick to simulate (== ticks simulated so far). */
  readonly tick: number;
  /** Highest tick whose remote input is known for every earlier tick, or -1. */
  readonly confirmed: number;
  readonly state: Readonly<MatchState>;
  readonly stats: PeerStats;
  /** One wall-clock tick (16.7 ms): receive/predict/rollback/advance and send. */
  wall(): void;
  /** Hash of the confirmed state at a hash tick, if computed. */
  confirmedHash(tick: number): string | undefined;
}

export type PeerOptions = {
  side: Team;
  trace: Trace;
  transport: Transport;
  /** Own-input delay in ticks (spike default 2). */
  delay: number;
  /** Predicted ticks allowed outstanding before the peer stalls (spike default 8). */
  window: number;
  /** Input frames re-sent in every message (spike default 6). */
  redundancy: number;
  hashInterval: number;
};

export type PeerFactory = (o: PeerOptions) => RollbackPeerLike;

type Msg = { f: [number, number][]; a: number; h: [number, string][] };

const emptyStats = (): PeerStats => ({
  corrections: 0,
  visible: 0,
  ballVisible: 0,
  aiVisible: 0,
  humanVisible: 0,
  actionCorrections: 0,
  actionVisible: 0,
  carriedBallVisible: 0,
  maxDepth: 0,
  depthSum: 0,
  displacements: [],
  stallTicks: 0,
  predictedTicks: 0,
  desyncs: [],
});

const predictCode = (code: number): number => code & PREDICT_MASK;

export class ReferencePeer implements RollbackPeerLike {
  readonly stats = emptyStats();
  state: MatchState;
  tick = 0;
  confirmed = -1;
  private readonly local: number[] = [];
  private readonly remote: (number | undefined)[] = [];
  private readonly used: number[] = [];
  private readonly saves = new Map<number, MatchState>();
  private nextLocal = 0;
  private peerAck = 0;
  private earliestBad = Infinity;
  private nextHash: number;
  private readonly hashes = new Map<number, string>();
  private readonly peerHashes = new Map<number, string>();
  private readonly flagged = new Set<number>();
  private readonly total: number;

  constructor(private readonly o: PeerOptions) {
    this.state = newMatchState(o.trace.seed, o.trace.presetIndex);
    this.total = o.trace.ticks;
    this.nextHash = o.hashInterval;
    o.transport.onMessage((raw) => this.onMessage(raw));
  }

  private get mine(): readonly number[] {
    return this.o.side === 'home' ? this.o.trace.home : this.o.trace.away;
  }

  private onMessage(raw: string): void {
    let m: Msg;
    try {
      m = JSON.parse(raw) as Msg;
    } catch {
      return;
    }
    for (const [t, code] of m.f) {
      if (t < 0 || t >= this.total || this.remote[t] !== undefined) continue;
      this.remote[t] = code;
      if (t < this.tick && this.used[t] !== code) this.earliestBad = Math.min(this.earliestBad, t);
    }
    while (this.remote[this.confirmed + 1] !== undefined) this.confirmed += 1;
    this.peerAck = Math.max(this.peerAck, m.a);
    for (const [t, h] of m.h) {
      this.peerHashes.set(t, h);
      this.compare(t);
    }
  }

  private compare(t: number): void {
    const mine = this.hashes.get(t);
    const theirs = this.peerHashes.get(t);
    if (mine !== undefined && theirs !== undefined && mine !== theirs && !this.flagged.has(t)) {
      this.flagged.add(t);
      this.stats.desyncs.push(t);
    }
  }

  confirmedHash(tick: number): string | undefined {
    return this.hashes.get(tick);
  }

  private predict(t: number): number {
    for (let k = t - 1; k >= 0; k -= 1) {
      const c = this.remote[k];
      if (c !== undefined) return predictCode(c);
    }
    return NEUTRAL_CODE;
  }

  private remoteFor(t: number): number {
    return this.remote[t] ?? this.predict(t);
  }

  private stepFor(state: MatchState, t: number): void {
    const mine = this.local[t] ?? NEUTRAL_CODE;
    const theirs = this.remoteFor(t);
    this.used[t] = theirs;
    if (this.o.side === 'home') stepCodes(state, mine, theirs);
    else stepCodes(state, theirs, mine);
  }

  private rollback(from: number): void {
    const before = this.state;
    const r = structuredClone(this.saves.get(from)!);
    let byAction = false;
    for (let t = from; t < this.tick; t += 1) {
      const known = this.remote[t];
      if (known !== undefined && this.used[t] !== undefined && ((known ^ this.used[t]!) & 0x30) !== 0) byAction = true;
      this.saves.set(t, structuredClone(r));
      this.stepFor(r, t);
    }
    this.record(before, r, this.tick - from, byAction);
    this.state = r;
  }

  private record(before: MatchState, after: MatchState, depth: number, byAction: boolean): void {
    const s = this.stats;
    s.corrections += 1;
    s.maxDepth = Math.max(s.maxDepth, depth);
    s.depthSum += depth;
    const humans = new Set<number>([before.controlledId.home ?? -1, before.controlledId.away ?? -1, after.controlledId.home ?? -1, after.controlledId.away ?? -1]);
    let human = 0;
    let ai = 0;
    for (let i = 0; i < before.athletes.length; i += 1) {
      const a = before.athletes[i]!;
      const b = after.athletes[i]!;
      const d = Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y);
      if (humans.has(a.id)) human = Math.max(human, d);
      else ai = Math.max(ai, d);
    }
    const ball = Math.hypot(before.ball.position.x - after.ball.position.x, before.ball.position.y - after.ball.position.y);
    const worst = Math.max(human, ai, ball);
    s.displacements.push(worst);
    if (byAction) s.actionCorrections += 1;
    if (worst >= VISIBLE_UNITS) {
      s.visible += 1;
      if (byAction) s.actionVisible += 1;
    }
    if (ball >= VISIBLE_UNITS) {
      s.ballVisible += 1;
      if (before.ball.carrierId !== null) s.carriedBallVisible += 1;
    }
    if (ai >= VISIBLE_UNITS) s.aiVisible += 1;
    if (human >= VISIBLE_UNITS) s.humanVisible += 1;
  }

  wall(): void {
    // Sample local inputs d ticks ahead and send.
    while (this.nextLocal <= this.tick + this.o.delay && this.nextLocal < this.total) {
      this.local[this.nextLocal] = this.mine[this.nextLocal] ?? NEUTRAL_CODE;
      this.nextLocal += 1;
    }
    if (this.earliestBad < this.tick) {
      this.rollback(this.earliestBad);
    }
    this.earliestBad = Infinity;
    if (this.tick < this.total) {
      if (this.tick - (this.confirmed + 1) >= this.o.window) {
        this.stats.stallTicks += 1;
      } else {
        this.saves.set(this.tick, structuredClone(this.state));
        if (this.remote[this.tick] === undefined) this.stats.predictedTicks += 1;
        this.stepFor(this.state, this.tick);
        this.tick += 1;
      }
    }
    // Confirmed-state hashes: the state before tick h is final once every earlier remote input is known.
    while (this.nextHash <= this.tick && this.confirmed >= this.nextHash - 1) {
      const s = this.saves.get(this.nextHash) ?? (this.nextHash === this.tick ? this.state : undefined);
      if (!s) break;
      this.hashes.set(this.nextHash, hashMatchState(s));
      this.compare(this.nextHash);
      this.nextHash += this.o.hashInterval;
    }
    for (const t of this.saves.keys()) if (t < Math.min(this.confirmed, this.nextHash - this.o.hashInterval) - 1) this.saves.delete(t);
    this.send();
  }

  private send(): void {
    const from = Math.max(0, Math.min(this.nextLocal - this.o.redundancy, this.peerAck), this.nextLocal - 32);
    const f: [number, number][] = [];
    for (let t = from; t < this.nextLocal; t += 1) f.push([t, this.local[t]!]);
    const h: [number, string][] = [];
    for (const t of [this.nextHash - 2 * this.o.hashInterval, this.nextHash - this.o.hashInterval]) {
      const v = this.hashes.get(t);
      if (v !== undefined) h.push([t, v]);
    }
    const msg: Msg = { f, a: this.confirmed + 1, h };
    this.o.transport.send(JSON.stringify(msg));
  }
}

export const referencePeer: PeerFactory = (o) => new ReferencePeer(o);

// ---- scenario runner -------------------------------------------------------------------------

export type NetScenario = {
  rttMs: number;
  jitterMs: number;
  /** 0..1 */
  loss: number;
  /** 'udp' = unordered datagrams with redundancy; 'tcp' = in-order stream with retransmission delay. */
  transport?: 'udp' | 'tcp';
  duplicate?: number;
  seed?: number;
};

export type RollbackScenario = NetScenario & {
  trace: Trace;
  delay?: number;
  window?: number;
  redundancy?: number;
  hashInterval?: number;
  createPeer?: PeerFactory;
};

export type PeerReport = {
  side: Team;
  stats: PeerStats;
  finalHash: string;
  link: EndStats;
};

export type MatchReport = {
  ticks: number;
  minutes: number;
  peers: Record<Team, PeerReport>;
  /** Both peers' final hash equals the zero-lag run on the true inputs. */
  oracle: boolean;
  zeroLagHash: string;
  desyncs: number;
  /** Hash checkpoints compared between the two peers. */
  hashChecks: number;
  correctionsPerMin: number;
  visiblePerMin: number;
  ballVisiblePerMin: number;
  aiVisiblePerMin: number;
  humanVisiblePerMin: number;
  /** Corrections per minute caused by an action mismatch, and how many of the visible ones. */
  actionCorrectionsPerMin: number;
  actionVisiblePerMin: number;
  /** Visible ball corrections per minute while the ball was carried. */
  carriedBallVisiblePerMin: number;
  p50: number;
  p95: number;
  maxDisplacement: number;
  maxDepth: number;
  meanDepth: number;
  /** Share of wall ticks the peers could not advance (the lockstep-style stall). */
  stallPct: number;
  predictedPct: number;
  /** Bytes per second sent by each peer. */
  bytesPerSec: number;
  /** Ticks (within the match) where the relay replaced a late input with neutral. Real-core runs only. */
  neutralFilled?: number;
  /** Rewinds the core itself counted (both peers); lets a test cross-check the measured corrections. */
  coreRollbacks?: number;
};

const quantile = (xs: readonly number[], p: number): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
};

/** Runs two peers over a simulated link for a full match, then drains the network and checks the oracle. */
export function runRollbackMatch(sc: RollbackScenario): MatchReport {
  const net = new VirtualNet();
  const link: UdpLinkOptions = {
    latencyMs: sc.rttMs / 2,
    jitterMs: sc.jitterMs,
    lossRate: sc.loss,
    duplicateRate: sc.duplicate ?? 0,
    mode: sc.transport === 'tcp' ? 'stream' : 'datagram',
    seed: sc.seed ?? 1,
  };
  const l = createUdpLink(net, link);
  const make = sc.createPeer ?? referencePeer;
  const base = { trace: sc.trace, delay: sc.delay ?? 2, window: sc.window ?? 8, redundancy: sc.redundancy ?? 6, hashInterval: sc.hashInterval ?? 60 };
  const home = make({ side: 'home', transport: l.a, ...base });
  const away = make({ side: 'away', transport: l.b, ...base });
  const total = sc.trace.ticks;
  let wallTicks = 0;
  const drainFrom = () => home.tick >= total && away.tick >= total;
  // Offset the two clocks by 5 ms so the peers are not phase-locked.
  for (let k = 0; k < total * 6 && !(drainFrom() && home.confirmed >= total - 1 && away.confirmed >= total - 1); k += 1) {
    net.advanceTo(k * TICK_MS);
    home.wall();
    net.advanceTo(k * TICK_MS + 5);
    away.wall();
    if (!drainFrom()) wallTicks += 1;
  }
  const truth = zeroLagHash(sc.trace);
  const peers: Record<Team, PeerReport> = {
    home: { side: 'home', stats: home.stats, finalHash: hashMatchState(home.state), link: l.a.stats },
    away: { side: 'away', stats: away.stats, finalHash: hashMatchState(away.state), link: l.b.stats },
  };
  let hashChecks = 0;
  for (let t = base.hashInterval; t <= total; t += base.hashInterval) {
    if (home.confirmedHash(t) !== undefined && away.confirmedHash(t) !== undefined) hashChecks += 1;
  }
  return buildReport({ peers, simTicks: home.tick, total, wallTicks, truth, hashChecks });
}

/** Shared by every runner: turns two peers' stats into the per-match report. */
export function buildReport(a: {
  peers: Record<Team, PeerReport>;
  simTicks: number;
  total: number;
  wallTicks: number;
  truth: string;
  hashChecks: number;
}): MatchReport {
  const { peers, total, truth } = a;
  const minutes = (a.simTicks * TICK_MS) / 60000;
  const both = [peers.home.stats, peers.away.stats];
  const sum = (f: (s: PeerStats) => number): number => both.reduce((acc, s) => acc + f(s), 0);
  const perMin = (n: number): number => n / 2 / Math.max(minutes, 1e-9);
  const disp = both.flatMap((s) => s.displacements);
  const corrections = sum((s) => s.corrections);
  return {
    ticks: a.simTicks,
    minutes,
    peers,
    oracle: peers.home.finalHash === truth && peers.away.finalHash === truth && a.simTicks === total,
    zeroLagHash: truth,
    desyncs: sum((s) => s.desyncs.length),
    hashChecks: a.hashChecks,
    correctionsPerMin: perMin(corrections),
    visiblePerMin: perMin(sum((s) => s.visible)),
    ballVisiblePerMin: perMin(sum((s) => s.ballVisible)),
    aiVisiblePerMin: perMin(sum((s) => s.aiVisible)),
    humanVisiblePerMin: perMin(sum((s) => s.humanVisible)),
    actionCorrectionsPerMin: perMin(sum((s) => s.actionCorrections)),
    actionVisiblePerMin: perMin(sum((s) => s.actionVisible)),
    carriedBallVisiblePerMin: perMin(sum((s) => s.carriedBallVisible)),
    p50: quantile(disp, 0.5),
    p95: quantile(disp, 0.95),
    maxDisplacement: Math.max(0, ...disp),
    maxDepth: Math.max(...both.map((s) => s.maxDepth)),
    meanDepth: corrections ? sum((s) => s.depthSum) / corrections : 0,
    stallPct: (100 * sum((s) => s.stallTicks)) / Math.max(2 * a.wallTicks, 1),
    predictedPct: (100 * sum((s) => s.predictedTicks)) / Math.max(2 * a.simTicks, 1),
    bytesPerSec: (peers.home.link.bytesSent + peers.away.link.bytesSent) / 2 / Math.max((total * TICK_MS) / 1000, 1e-9),
  };
}
