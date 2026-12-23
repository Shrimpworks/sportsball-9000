// Lockstep client (lead). Pure: time via `now()`, I/O via Transport, no DOM. The session
// drives it: each frame call pump(), then advance(maxTicks) as many fixed ticks as the frame
// budget allows. The sim steps ONLY relay-confirmed ticks, so every client sees identical
// inputs (including neutral fills for an AFK player).

import type { Difficulty, Intent, Team } from '../game/types';
import {
  type ConfTick,
  decodeIntent,
  encodeIntent,
  HASH_INTERVAL,
  type MatchParams,
  parseMessage,
  type ServerMessage,
  send,
} from './protocol';
import type { LockstepSim } from './sim';
import type { Transport } from './transport';

export type NetEvent =
  | { type: 'joined'; side: Team; peer: boolean }
  | { type: 'start'; params: MatchParams; resume: boolean }
  | { type: 'peer'; state: 'gone' | 'back'; side: Team }
  | { type: 'desync'; tick: number; epoch: number }
  | { type: 'end'; reason: 'forfeit' | 'abort' | 'finished'; winner: Team | null };

export type NetplayState = 'connecting' | 'lobby' | 'playing' | 'finished' | 'ended';

export type NetplayOptions = {
  transport: Transport;
  now: () => number;
  room: string;
  token: string;
  simVersion: string;
  /** Build the sim for the agreed match parameters. */
  createSim: (params: MatchParams) => LockstepSim;
  /** The local player's CURRENT key state, sampled once per tick slot. */
  sample: () => Intent;
  onEvent?: (e: NetEvent) => void;
};

const MAX_FRAMES = 60;
const RESEND_MS = 50;
const SNAPSHOTS_KEPT = 4;

export class Netplay {
  state: NetplayState = 'connecting';
  side: Team | null = null;
  params: MatchParams | null = null;
  sim: LockstepSim | null = null;
  /** Confirmed ticks held (index = tick). */
  readonly conf: ConfTick[] = [];
  endInfo: { reason: 'forfeit' | 'abort' | 'finished'; winner: Team | null } | null = null;
  /** Wall time at which stepping first starved (null while stepping or finished). */
  stalledSince: number | null = null;
  halted = false;
  epoch = 0;
  stats = { sent: 0, resyncs: 0, ignored: 0 };

  private codes: number[] = [];
  private nextSend = 0;
  private lastSendAt = -1e9;
  private snaps = new Map<number, string>();
  private resultSent = false;
  private transport: Transport;
  private wantReady = false;
  private lastHandshakeAt = -1e9;

  constructor(private o: NetplayOptions) {
    this.transport = o.transport;
    this.bind();
  }

  private bind(): void {
    this.transport.onMessage((raw) => this.onMessage(raw));
    this.transport.onClose(() => {});
    this.sendMsg(send({ t: 'hello', simVersion: this.o.simVersion, room: this.o.room, token: this.o.token }));
  }

  /** Reconnect on a fresh transport: the relay replays `start` and the confirmed log. */
  rebind(transport: Transport): void {
    this.transport = transport;
    this.sim = null;
    this.conf.length = 0;
    this.codes = [];
    this.nextSend = 0;
    this.snaps.clear();
    this.resultSent = false;
    this.halted = false;
    this.state = 'connecting';
    this.wantReady = true;
    this.bind();
  }

  ready(): void {
    this.wantReady = true;
    this.lastHandshakeAt = this.o.now();
    this.sendMsg(send({ t: 'ready' }));
  }

  leave(): void {
    this.sendMsg(send({ t: 'leave' }));
    this.transport.close();
    this.state = 'ended';
  }

  private sendMsg(m: string): void {
    this.stats.sent++;
    this.transport.send(m);
  }

  // ---- inbound ----

  private onMessage(raw: string): void {
    const m = parseMessage(raw) as ServerMessage | null;
    if (!m) {
      this.stats.ignored++;
      return;
    }
    switch (m.t) {
      case 'joined':
        this.side = m.side;
        if (this.state === 'connecting') this.state = 'lobby';
        this.o.onEvent?.({ type: 'joined', side: m.side, peer: m.peer });
        break;
      case 'start':
        if (m.side) this.side = m.side;
        if (this.sim && !m.resume) break; // duplicate start (resent until we send input)
        this.params = m.params;
        this.sim = this.o.createSim(m.params);
        this.conf.length = 0;
        this.codes = [];
        this.nextSend = 0;
        this.snaps.clear();
        this.snaps.set(0, this.sim.snapshot());
        this.state = 'playing';
        this.o.onEvent?.({ type: 'start', params: m.params, resume: m.resume });
        break;
      case 'conf':
        if (m.from <= this.conf.length) {
          for (let i = 0; i < m.ticks.length; i++) {
            if (m.from + i >= this.conf.length) this.conf.push(m.ticks[i]!);
          }
        }
        break;
      case 'desync':
        this.onDesync(m.tick, m.n);
        break;
      case 'snapshot':
        if (this.sim && this.halted) {
          this.restoreTo(m.tick, m.state);
        }
        break;
      case 'peer':
        this.o.onEvent?.({ type: 'peer', state: m.state, side: m.side });
        break;
      case 'end':
        this.endInfo = { reason: m.reason, winner: m.winner };
        this.state = m.reason === 'finished' ? 'finished' : 'ended';
        this.o.onEvent?.({ type: 'end', reason: m.reason, winner: m.winner });
        break;
      default:
        break;
    }
  }

  private onDesync(tick: number, epoch: number): void {
    if (!this.sim || epoch <= this.epoch) return;
    this.epoch = epoch;
    this.halted = true;
    this.stats.resyncs++;
    this.o.onEvent?.({ type: 'desync', tick, epoch });
    const verified = tick - HASH_INTERVAL;
    if (this.side === 'home') {
      const state = this.snaps.get(verified);
      if (state === undefined) return; // cannot resync: the relay aborts on the next mismatch
      this.sendMsg(send({ t: 'snapshot', tick: verified, state }));
      this.restoreTo(verified, state);
    }
  }

  private restoreTo(tick: number, state: string): void {
    if (!this.sim) return;
    this.sim.restore(state);
    for (const t of [...this.snaps.keys()]) if (t > tick) this.snaps.delete(t);
    this.halted = false;
  }

  // ---- outbound / stepping ----

  /** Sample local input ahead of the sim by `inputDelay` ticks and (re)send unconfirmed frames. */
  pump(): void {
    // Handshake messages can be lost: repeat hello / ready until the relay answers.
    if (!this.sim && (this.state === 'connecting' || this.state === 'lobby') && this.o.now() - this.lastHandshakeAt >= 200) {
      this.lastHandshakeAt = this.o.now();
      if (this.state === 'connecting') {
        this.sendMsg(send({ t: 'hello', simVersion: this.o.simVersion, room: this.o.room, token: this.o.token }));
      } else if (this.wantReady) {
        this.sendMsg(send({ t: 'ready' }));
      }
    }
    if (!this.sim || !this.params || (this.state !== 'playing' && this.state !== 'finished')) return;
    const now = this.o.now();
    let fresh = false;
    if (this.state === 'playing' && !this.halted) {
      while (this.nextSend < this.sim.tick + this.params.inputDelay) {
        this.codes[this.nextSend++] = encodeIntent(this.o.sample());
        fresh = true;
      }
    }
    if (!fresh && now - this.lastSendAt < RESEND_MS) return;
    this.lastSendAt = now;
    const from = Math.max(this.conf.length, this.nextSend - MAX_FRAMES, 0);
    const frames: [number, number][] = [];
    for (let t = from; t < this.nextSend; t++) frames.push([t, this.codes[t]!]);
    this.sendMsg(send({ t: 'in', frames, ack: this.conf.length }));
  }

  /** Step up to `maxTicks` confirmed ticks; returns how many were stepped. */
  advance(maxTicks: number): number {
    const sim = this.sim;
    if (!sim || this.state !== 'playing' || this.halted) return 0;
    let n = 0;
    while (n < maxTicks && !sim.finished && sim.tick < this.conf.length) {
      const [h, a] = this.conf[sim.tick]!;
      sim.step(decodeIntent(h), decodeIntent(a));
      n++;
      if (sim.tick % HASH_INTERVAL === 0) {
        this.snaps.set(sim.tick, sim.snapshot());
        if (this.snaps.size > SNAPSHOTS_KEPT + 1) {
          const oldest = Math.min(...this.snaps.keys());
          this.snaps.delete(oldest);
        }
        this.sendMsg(send({ t: 'hash', tick: sim.tick, h: sim.hash(), e: this.epoch }));
      }
    }
    if (sim.finished && !this.resultSent) {
      this.resultSent = true;
      this.state = 'finished';
      this.sendMsg(send({ t: 'result', tick: sim.tick, h: sim.hash() }));
    }
    this.stalledSince = n === 0 && !sim.finished && sim.tick >= this.conf.length ? (this.stalledSince ?? this.o.now()) : null;
    return n;
  }

  get tick(): number {
    return this.sim?.tick ?? 0;
  }

  get difficulty(): Record<Team, Difficulty> | null {
    return this.params?.difficulty ?? null;
  }
}
