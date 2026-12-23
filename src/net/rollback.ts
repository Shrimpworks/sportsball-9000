// Rollback (GGPO-style) synchronizer (lead). Pure: no DOM, clocks, sockets or randomness.
//
// Both clients run the sim in real time. Local input is sampled `inputDelay` ticks ahead; the
// remote player's missing input is PREDICTED (repeat move and sprint, never repeat actions). When
// the real input arrives and differs, the sim rewinds to a saved tick and re-simulates. It only
// stalls when more than `window` ticks past the last fully-confirmed tick. Input frames carry
// absolute tick numbers and are sent redundantly, so delivery may be unordered or lossy (WebRTC
// later). Authoritative `override()` (relay neutral fill) is just another input correction.
//
// Presentation cues must wait for confirmed ticks: `confirmed` = ticks that can no longer change.

import { HASH_INTERVAL, NEUTRAL_CODE, decodeIntent, encodeIntent } from './protocol';
import type { Intent, Team } from '../game/types';
import type { LockstepSim } from './sim';

const ACTION_BITS = 0x30;
/** Prediction for an unknown remote input: keep direction and sprint, drop the action. */
export const predictCode = (code: number): number => code & ~ACTION_BITS & 127;

export type RollbackOptions = {
  sim: LockstepSim;
  side: Team;
  /** Local input delay in ticks (default 2 = 33 ms). */
  inputDelay?: number;
  /** Max ticks simulated beyond the last confirmed one before stalling (default 8). */
  window?: number;
  /** Input frames per message (default 6). */
  redundancy?: number;
  /** The local player's current key state. */
  sample: () => Intent;
  /** Fired around every rewind-and-replay (D's harness measures visible corrections here). */
  onRollback?: (phase: 'before' | 'after', info: { from: number; to: number }) => void;
  /** DEV diagnostics: sample / remote / rollback events (see netlog). Never affects the simulation. */
  trace?: (type: string, data: Record<string, unknown>) => void;
};

export type AdvanceResult = 'stepped' | 'stalled' | 'throttled' | 'finished';

export class Rollback {
  readonly side: Team;
  readonly peer: Team;
  readonly sim: LockstepSim;
  readonly delay: number;
  readonly window: number;
  readonly redundancy: number;
  /** Ticks [0, confirmed) were simulated with real inputs for both players. */
  confirmed = 0;
  /** Hash checkpoints ready to send (drain with takeHashes). */
  private hashes: { tick: number; h: string }[] = [];
  stats = { steps: 0, rollbacks: 0, resimTicks: 0, maxDepth: 0, stalls: 0, throttled: 0, unrecoverable: 0, depthSum: 0 };
  /** Sim tick at which each stalled slot happened (capped), to tell a startup transient from steady stalls. */
  stallTicks: number[] = [];

  private inp: Record<Team, (number | undefined)[]> = { home: [], away: [] };
  private used: Record<Team, number[]> = { home: [], away: [] };
  private ring = new Map<number, unknown>();
  private verified = new Map<number, unknown>();
  private contigPtr: Record<Team, number> = { home: 0, away: 0 };
  /** Own inputs for ticks < ownAuth have been accepted by the relay (authoritative). */
  private ownAuth = 0;
  private pendingFrom: number | null = null;
  private pendingWhy: Record<string, unknown> | null = null;
  private nextSample = 0;
  private nextHash = HASH_INTERVAL;
  // frame advantage (GGPO-lite)
  private myDiff = 0;
  private haveDiff = false;
  private peerAdv = 0;
  private debt = 0;

  constructor(private o: RollbackOptions) {
    this.sim = o.sim;
    this.side = o.side;
    this.peer = o.side === 'home' ? 'away' : 'home';
    this.delay = o.inputDelay ?? 2;
    this.window = o.window ?? 8;
    this.redundancy = o.redundancy ?? 6;
    for (let t = 0; t < this.delay; t++) this.inp[this.side][t] = NEUTRAL_CODE;
    this.nextSample = this.delay;
    this.ring.set(0, this.save());
    this.verified.set(0, this.save());
  }

  get tick(): number {
    return this.sim.tick;
  }
  /** Local frame-lead estimate, sent to the peer as `adv`. */
  get localDiff(): number {
    return this.myDiff;
  }

  private save(): unknown {
    return this.sim.save ? this.sim.save() : JSON.parse(this.sim.snapshot());
  }
  private load(saved: unknown): void {
    if (this.sim.load) this.sim.load(saved);
    else this.sim.restore(JSON.stringify(saved));
  }
  private hashOf(saved: unknown): string {
    if (this.sim.hashSaved) return this.sim.hashSaved(saved);
    const cur = this.save();
    this.load(saved);
    const h = this.sim.hash();
    this.load(cur);
    return h;
  }

  // ---- input bookkeeping ----

  /** A real (confirmed) input for `side` at `tick` (own frames use sampleThrough). First value wins. */
  receiveActual(side: Team, tick: number, code: number): void {
    const arr = this.inp[side];
    if (arr[tick] !== undefined) return;
    arr[tick] = code & 127;
    this.o.trace?.('remote', { side, tick, code: arr[tick], used: tick < this.sim.tick ? this.used[side][tick] : null });
    this.checkPending(side, tick, 'remote');
  }

  /** Authoritative override (relay neutral fill): replaces any value for ticks [from, to]. */
  override(side: Team, from: number, to: number, code = NEUTRAL_CODE): void {
    for (let t = from; t <= to; t++) {
      this.inp[side][t] = code;
      this.checkPending(side, t, 'override');
    }
  }

  private checkPending(side: Team, tick: number, kind: 'remote' | 'override'): void {
    if (tick < this.sim.tick && this.used[side][tick] !== this.inp[side][tick]) {
      if (this.pendingFrom === null || tick < this.pendingFrom) {
        this.pendingWhy = this.o.trace ? { kind, side, tick, predicted: this.used[side][tick], actual: this.inp[side][tick] } : null;
      }
      this.pendingFrom = this.pendingFrom === null ? tick : Math.min(this.pendingFrom, tick);
    }
  }

  /** The relay accepted our inputs contiguously through tick `n` (exclusive). */
  setOwnAuthority(n: number): void {
    if (n > this.ownAuth) this.ownAuth = n;
  }

  /** Ticks that can no longer change: real inputs for the peer AND relay-accepted own inputs. */
  get authoritative(): number {
    return Math.min(this.confirmed, this.ownAuth);
  }

  /** During pump(), a relay overwrite may be waiting for the next advance() to repair the ring. */
  get presentationTick(): number {
    return Math.min(this.authoritative, this.pendingFrom ?? this.tick);
  }

  /** Borrow a past checkpoint for synchronous, read-only presentation. The current tick lives on sim. */
  savedState(tick: number): unknown {
    return tick <= this.presentationTick ? this.ring.get(tick) : undefined;
  }

  /** Note a peer message: its sender tick and its own frame-lead estimate. */
  observe(peerTick: number, peerAdv: number): void {
    const d = this.sim.tick - peerTick;
    this.myDiff = this.haveDiff ? 0.9 * this.myDiff + 0.1 * d : d;
    this.haveDiff = true;
    this.peerAdv = peerAdv;
  }

  private sampleThrough(tick: number): void {
    while (this.nextSample <= tick) {
      // Never overwrite an authoritative value (a relay fill that arrived while we were away).
      if (this.inp[this.side][this.nextSample] === undefined) {
        const intent = this.o.sample();
        const code = encodeIntent(intent);
        this.inp[this.side][this.nextSample] = code;
        this.o.trace?.('sample', { target: this.nextSample, code, ...(intent.action ? { action: intent.action } : {}) });
      }
      this.nextSample++;
    }
  }

  /** The last `redundancy` local frames, newest first-class: [tick, code][] (oldest first). */
  outFrames(): [number, number][] {
    const newest = this.nextSample - 1;
    const out: [number, number][] = [];
    const start = Math.max(0, newest - this.redundancy + 1);
    // The oldest frames the relay has not confirmed (ownAuth) are repeated too: a frame lost before the
    // match stalls would otherwise never be resent and the relay's contiguous log would wedge there.
    for (let t = this.ownAuth; t < Math.min(start, this.ownAuth + this.redundancy); t++) out.push([t, this.inp[this.side][t]!]);
    for (let t = start; t <= newest; t++) out.push([t, this.inp[this.side][t]!]);
    return out;
  }

  /** First tick for which this side's real input is still unknown (contiguous prefix length). */
  contiguous(side: Team): number {
    let t = this.contigPtr[side];
    while (this.inp[side][t] !== undefined) t++;
    this.contigPtr[side] = t;
    return t;
  }

  /** Highest tick for which both players' real inputs are known (exclusive bound). */
  knownThrough(): number {
    return Math.min(this.contiguous('home'), this.contiguous('away'));
  }

  private codeFor(side: Team, tick: number): number {
    const actual = this.inp[side][tick];
    if (actual !== undefined) return actual;
    if (side === this.side) return NEUTRAL_CODE;
    for (let t = tick - 1; t >= Math.max(0, tick - 64); t--) {
      const c = this.inp[side][t];
      if (c !== undefined) return predictCode(c);
    }
    return NEUTRAL_CODE;
  }

  private stepTick(): void {
    const t = this.sim.tick;
    const h = this.codeFor('home', t);
    const a = this.codeFor('away', t);
    this.used.home[t] = h;
    this.used.away[t] = a;
    this.sim.step(decodeIntent(h), decodeIntent(a));
  }

  // ---- the per-tick driver ----

  /** Call once per real 60 Hz tick slot. 'throttled' and 'stalled' slots are NOT retried. */
  advance(): AdvanceResult {
    const sim = this.sim;
    if (sim.finished) {
      // The tail of the match may still hold predicted inputs: keep correcting and confirming.
      if (this.pendingFrom !== null) this.rollback();
      this.updateConfirmed();
      this.emitHashes();
      return 'finished';
    }
    this.sampleThrough(sim.tick + this.delay);
    if (this.pendingFrom !== null) this.rollback();
    this.updateConfirmed();
    if (sim.tick - this.confirmed >= this.window) {
      this.stats.stalls++;
      if (this.stallTicks.length < 2000) this.stallTicks.push(sim.tick);
      return 'stalled';
    }
    if (this.shouldThrottle()) {
      this.stats.throttled++;
      return 'throttled';
    }
    this.ring.set(sim.tick, this.save());
    this.stepTick();
    this.stats.steps++;
    this.updateConfirmed();
    this.emitHashes();
    return 'stepped';
  }

  private rollback(): void {
    const from = this.pendingFrom!;
    const why = this.pendingWhy;
    this.pendingFrom = null;
    this.pendingWhy = null;
    const to = this.sim.tick;
    const saved = this.ring.get(from);
    if (saved === undefined) {
      this.stats.unrecoverable++;
      return;
    }
    this.o.onRollback?.('before', { from, to });
    this.load(saved);
    for (let t = from; t < to; t++) {
      if (t > from) this.ring.set(t, this.save());
      this.stepTick();
    }
    this.stats.rollbacks++;
    this.stats.resimTicks += to - from;
    this.stats.depthSum += to - from;
    this.stats.maxDepth = Math.max(this.stats.maxDepth, to - from);
    this.o.onRollback?.('after', { from, to });
    this.o.trace?.('rollback', { from, to, depth: to - from, ...(why ?? {}) });
  }

  /** Buffer sizes for the dev log heartbeat. */
  debugSizes(): { ring: number; verified: number; homeInputs: number; awayInputs: number } {
    return { ring: this.ring.size, verified: this.verified.size, homeInputs: this.inp.home.length, awayInputs: this.inp.away.length };
  }

  private updateConfirmed(): void {
    let c = this.confirmed;
    while (c < this.sim.tick && this.inp.home[c] !== undefined && this.inp.away[c] !== undefined) c++;
    this.confirmed = c;
  }

  private emitHashes(): void {
    while (this.nextHash <= this.authoritative) {
      const T = this.nextHash;
      let saved: unknown;
      if (T === this.sim.tick) saved = this.save();
      else saved = this.ring.get(T);
      if (saved === undefined) {
        this.nextHash += HASH_INTERVAL;
        continue;
      }
      this.hashes.push({ tick: T, h: this.hashOf(saved) });
      this.verified.set(T, saved);
      for (const k of [...this.verified.keys()]) if (k < T - 3 * HASH_INTERVAL) this.verified.delete(k);
      this.nextHash += HASH_INTERVAL;
    }
    // Retain a quarter second of already-saved history for batched presentation updates.
    const floor = Math.min(this.authoritative - 15, this.nextHash - 1);
    for (const k of this.ring.keys()) if (k < floor || k < this.sim.tick - 240) this.ring.delete(k);
  }

  takeHashes(): { tick: number; h: string }[] {
    const h = this.hashes;
    this.hashes = [];
    return h;
  }

  private shouldThrottle(): boolean {
    const s = (this.myDiff - this.peerAdv) / 2;
    if (s > 1.5) {
      this.debt += Math.min(0.3, (s - 1) / 16);
      if (this.debt >= 1) {
        this.debt -= 1;
        return true;
      }
    } else {
      this.debt = 0;
    }
    return false;
  }

  // ---- resync (host snapshot of a verified tick) ----

  /** JSON-serializable state at a verified hash tick (host sends it on desync). */
  verifiedState(tick: number): unknown {
    return this.verified.get(tick);
  }

  /** Adopt the host's verified state at `tick` and re-simulate forward with the known inputs. */
  resyncTo(saved: unknown, tick: number): void {
    const to = Math.max(this.sim.tick, tick);
    this.load(saved);
    this.ring.clear();
    this.pendingFrom = null;
    this.confirmed = Math.min(this.confirmed, tick);
    this.nextHash = tick + HASH_INTERVAL;
    this.verified.set(tick, saved);
    for (let t = tick; t < to; t++) {
      this.ring.set(t, this.save());
      this.stepTick();
    }
    this.updateConfirmed();
  }
}
