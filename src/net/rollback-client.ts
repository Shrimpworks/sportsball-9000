// Rollback client (lead): the network glue around Rollback. Pure (time via now(), I/O via
// Transport, no DOM). The session calls pump() every frame (handshake retries, heartbeat) and
// step() once per fixed 60 Hz tick slot. Transport delivery may be unordered or lossy.

import type { Difficulty, Intent, Team } from '../game/types';
import {
  HASH_INTERVAL,
  type DevParams,
  type JoinRefusal,
  type LobbyMessage,
  type MatchParams,
  parseMessage,
  send,
  type ServerMessage,
} from './protocol';
import { type AdvanceResult, Rollback } from './rollback';
import type { LockstepSim } from './sim';
import type { Transport } from './transport';

export type RollbackEvent =
  | { type: 'joined'; side: Team; peer: boolean }
  | { type: 'start'; params: MatchParams; resume: boolean }
  | { type: 'peer'; state: 'gone' | 'back'; side: Team }
  | { type: 'lobby'; lobby: LobbyMessage }
  | { type: 'rematch'; want: Record<Team, boolean> }
  | { type: 'desync'; tick: number; epoch: number }
  | { type: 'end'; reason: 'forfeit' | 'abort' | 'finished'; winner: Team | null };

export type RollbackClientOptions = {
  transport: Transport;
  now: () => number;
  room: string;
  token: string;
  simVersion: string;
  createSim: (params: MatchParams) => LockstepSim;
  sample: () => Intent;
  /** Explicit seat: host = home, guest = away. Omitted: first joiner is home. */
  role?: 'host' | 'guest';
  /** Host only: AI level of the other 8 athletes (sent in hello; the relay carries it into the start params). */
  ai?: Difficulty;
  /** Host only, DEV MODE builds: 'match'-scope dev settings (a staging/dev relay carries them into the start params). */
  dev?: DevParams;
  inputDelay?: number;
  window?: number;
  onRollback?: (phase: 'before' | 'after', info: { from: number; to: number }, sim: LockstepSim) => void;
  onEvent?: (e: RollbackEvent) => void;
  /** DEV diagnostics passed through to Rollback. */
  trace?: (type: string, data: Record<string, unknown>) => void;
};

export type ClientState = 'connecting' | 'lobby' | 'playing' | 'finished' | 'ended';

const RESEND_MS = 200;
const CATCH_UP_TICKS = 120;

export class RollbackClient {
  state: ClientState = 'connecting';
  side: Team | null = null;
  params: MatchParams | null = null;
  rb: Rollback | null = null;
  endInfo: { reason: 'forfeit' | 'abort' | 'finished'; winner: Team | null } | null = null;
  halted = false;
  epoch = 0;
  /** The relay refused us (build mismatch, room full, wrong room), if it did. */
  lastError: { code: string; message: string; reason?: JoinRefusal } | null = null;
  /** The transport closed (relay unreachable or dropped us). */
  closed = false;
  /** Whether the opponent is currently in the room (from joined / peer messages). */
  peerPresent = false;
  stats = { sent: 0, resyncs: 0, ignored: 0, stalledSlots: 0, throttledSlots: 0 };

  private transport: Transport;
  private wantReady = false;
  /** Ready-up: the flag we want; `pendingReady` is set until a lobby snapshot confirms it (then relay resets are adopted). */
  private desiredReady = true;
  private pendingReady: boolean | null = null;
  private lastReadySentAt = -1e9;
  /** Newest lobby snapshot (waiting room) and the `now()` it arrived at; durations in it are relative. */
  lobby: LobbyMessage | null = null;
  lobbyAt = 0;
  /** Rematch handshake: who has asked (relay snapshot) and whether we did. */
  rematchWant: Record<Team, boolean> = { home: false, away: false };
  private wantRematch = false;
  private lastRematchAt = -1e9;
  /** The newest lobby follows an accepted rematch: the relay swapped our side (it then counts down at once). */
  sidesSwapped = false;
  /** A result screen reconnecting after its socket dropped: the hello is repeated until `joined` (or a refusal). */
  private rejoinPending = false;
  /** Smoothed client<->relay round trip in ms (null until the first pong); the peer link is about 2x this. */
  rttMs: number | null = null;
  private lastPingAt = -1e9;
  /** now() of the latest relay neutral-fill for each seat (drives "Opponent not responding"). */
  lastFillAt: Record<Team, number> = { home: -1e9, away: -1e9 };
  private lastHandshakeAt = -1e9;
  private lastSendAt = -1e9;
  private resultSent = false;
  private resultMsg: string | null = null;
  private lastResultAt = 0;

  constructor(private o: RollbackClientOptions) {
    this.transport = o.transport;
    this.bind();
  }

  private bind(): void {
    const t = this.transport;
    // A replaced socket that closes (or speaks) late must not mark the new connection closed or feed it messages.
    t.onMessage((raw) => {
      if (this.transport === t) this.onMessage(raw);
    });
    this.closed = false;
    t.onClose(() => {
      if (this.transport === t) this.closed = true;
    });
    this.sendHello();
  }

  private sendHello(): void {
    this.lastHandshakeAt = this.o.now();
    this.sendMsg(send({ t: 'hello', simVersion: this.o.simVersion, room: this.o.room, token: this.o.token, ...(this.o.role ? { role: this.o.role } : {}), ...(this.o.role === 'host' && this.o.ai ? { ai: this.o.ai } : {}), ...(this.o.role === 'host' && this.o.dev && Object.keys(this.o.dev).length > 0 ? { dev: this.o.dev } : {}), ...(this.rejoinPending ? { rejoin: 'result' as const } : {}) }));
  }

  /** Whether a result-screen reconnect is waiting for the relay's answer. */
  get rejoining(): boolean {
    return this.rejoinPending;
  }

  /**
   * The socket dropped while the result screen is up: reconnect to THAT screen. Unlike `rebind`, the finished match,
   * the score and our own rematch request are kept (the request is re-sent once the relay knows us again). The relay
   * refuses with `error room` if the room no longer holds the match; `lastError` tells the session to stop trying.
   */
  rejoinResult(transport: Transport): void {
    if (this.state !== 'finished') return;
    this.transport = transport;
    this.lastError = null;
    this.rejoinPending = true;
    this.bind();
  }

  rebind(transport: Transport): void {
    this.transport = transport;
    this.rejoinPending = false;
    this.rb = null;
    this.resultSent = false;
    this.resultMsg = null;
    this.halted = false;
    this.state = 'connecting';
    this.wantReady = true;
    this.lobby = null;
    this.bind();
  }

  /** Legacy: ready now (no waiting-room UI). */
  ready(): void {
    this.setReady(true);
  }

  /** Result screen: ask for a rematch (repeated until the relay returns the room to the lobby). */
  requestRematch(): void {
    if (this.state !== 'finished') return;
    this.wantRematch = true;
    this.lastRematchAt = this.o.now();
    this.sendMsg(send({ t: 'rematch' }));
  }

  /** The room went back to the lobby: forget the finished match (same seats, new seed on start). */
  private resetForRematch(): void {
    this.rb = null;
    this.endInfo = null;
    this.halted = false;
    this.epoch = 0;
    this.resultSent = false;
    this.resultMsg = null;
    this.wantRematch = false;
    this.rematchWant = { home: false, away: false };
    this.pendingReady = null;
    this.desiredReady = false;
    this.wantReady = false;
    this.params = null;
    this.state = 'lobby';
  }

  /** Waiting room toggle. Safe to repeat; the relay ignores it once the kickoff countdown runs. */
  setReady(flag: boolean): void {
    this.wantReady = true;
    this.desiredReady = flag;
    this.pendingReady = flag;
    this.lastHandshakeAt = this.o.now();
    this.lastReadySentAt = this.o.now();
    this.sendMsg(send({ t: 'ready', ready: flag }));
  }

  /** What the relay says about our own ready flag (false until a lobby snapshot arrives). */
  get isReady(): boolean {
    const mine = this.side ? this.lobby?.seats[this.side]?.ready : undefined;
    return this.pendingReady ?? mine ?? false;
  }

  /** Ms left until the forced start, interpolated from the last snapshot (relay-authoritative, clock-skew free). */
  lobbyRemainingMs(): number | null {
    if (!this.lobby || this.lobby.phase === 'waiting') return null;
    return Math.max(0, this.lobby.remainingMs - (this.o.now() - this.lobbyAt));
  }
  lobbyStartsInMs(): number | null {
    if (!this.lobby || this.lobby.phase !== 'countdown' || this.lobby.startsInMs === undefined) return null;
    return Math.max(0, this.lobby.startsInMs - (this.o.now() - this.lobbyAt));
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

  get sim(): LockstepSim | null {
    return this.rb?.sim ?? null;
  }
  get tick(): number {
    return this.rb?.tick ?? 0;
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
        this.rejoinPending = false;
        this.side = m.side;
        this.peerPresent = m.peer;
        this.lastError = null;
        if (this.state === 'connecting') this.state = 'lobby';
        this.o.onEvent?.({ type: 'joined', side: m.side, peer: m.peer });
        break;
      case 'lobby':
        if (this.lobby && m.n <= this.lobby.n) break; // older or duplicate snapshot (unordered delivery)
        if (this.state === 'finished') {
          // A newer lobby after full time = a rematch was accepted (sides swapped) or the opponent came back (same sides).
          const before = this.side;
          this.resetForRematch();
          this.sidesSwapped = !!m.you && before !== null && m.you !== before;
        }
        this.lobby = m;
        this.lobbyAt = this.o.now();
        if (m.you) this.side = m.you; // sides swap on a rematch
        if (this.side) {
          const mine = m.seats[this.side].ready;
          if (this.pendingReady !== null && mine === this.pendingReady) this.pendingReady = null; // confirmed
          if (this.pendingReady === null) this.desiredReady = mine; // adopt relay resets (a peer left, ...)
        }
        this.o.onEvent?.({ type: 'lobby', lobby: m });
        break;
      case 'pong': {
        const sample = this.o.now() - m.ts;
        if (sample >= 0 && sample < 60_000) this.rttMs = this.rttMs === null ? sample : 0.8 * this.rttMs + 0.2 * sample;
        break;
      }
      case 'rematch':
        this.rematchWant = m.want;
        this.o.onEvent?.({ type: 'rematch', want: m.want });
        break;
      case 'start':
        if (m.side) this.side = m.side;
        if (this.rb && !m.resume && this.state === 'finished' && this.params && m.params.seed !== this.params.seed) this.resetForRematch(); // missed the lobby snapshot
        if (this.rb && !m.resume) break;
        this.startMatch(m.params);
        this.o.onEvent?.({ type: 'start', params: m.params, resume: m.resume });
        break;
      case 'in': {
        const rb = this.rb;
        if (!rb || !('side' in m) || m.side === this.side) break;
        for (const [tick, code] of m.frames) rb.receiveActual(m.side, tick, code);
        if (m.tick !== undefined) rb.observe(m.tick, m.adv ?? 0);
        if (m.echo !== undefined) rb.setOwnAuthority(m.echo);
        break;
      }
      case 'fill':
        this.lastFillAt[m.side] = this.o.now();
        this.rb?.override(m.side, m.from, m.to);
        if (m.echo !== undefined) this.rb?.setOwnAuthority(m.echo);
        break;
      case 'conf': {
        // Reconnect: the relay's authoritative log for both players.
        const rb = this.rb;
        if (!rb) break;
        for (let i = 0; i < m.ticks.length; i++) {
          rb.override('home', m.from + i, m.from + i, m.ticks[i]![0]);
          rb.override('away', m.from + i, m.from + i, m.ticks[i]![1]);
        }
        rb.setOwnAuthority(m.from + m.ticks.length);
        break;
      }
      case 'desync':
        this.onDesync(m.tick, m.n);
        break;
      case 'snapshot':
        if (this.rb && this.halted) {
          this.rb.resyncTo(JSON.parse(m.state), m.tick);
          this.halted = false;
        }
        break;
      case 'error':
        this.rejoinPending = false;
        this.lastError = { code: m.code, message: m.message, ...(m.reason ? { reason: m.reason } : {}) };
        break;
      case 'peer':
        this.peerPresent = m.state === 'back';
        this.o.onEvent?.({ type: 'peer', state: m.state, side: m.side });
        break;
      case 'end':
        if (this.state === 'lobby') break; // a repeated end notice of the match we already left via rematch
        this.endInfo = { reason: m.reason, winner: m.winner };
        this.state = m.reason === 'finished' ? 'finished' : 'ended';
        this.o.onEvent?.({ type: 'end', reason: m.reason, winner: m.winner });
        break;
      default:
        break;
    }
  }

  private startMatch(params: MatchParams): void {
    this.params = params;
    const sim = this.o.createSim(params);
    this.rb = new Rollback({
      sim,
      side: this.side ?? 'home',
      inputDelay: this.o.inputDelay ?? params.inputDelay,
      ...(this.o.window !== undefined ? { window: this.o.window } : {}),
      sample: this.o.sample,
      ...(this.o.trace ? { trace: this.o.trace } : {}),
      ...(this.o.onRollback ? { onRollback: (phase: 'before' | 'after', info: { from: number; to: number }) => this.o.onRollback!(phase, info, sim) } : {}),
    });
    this.state = 'playing';
    this.resultSent = false;
  }

  private onDesync(tick: number, epoch: number): void {
    const rb = this.rb;
    if (!rb || epoch <= this.epoch) return;
    this.epoch = epoch;
    this.halted = true;
    this.stats.resyncs++;
    this.o.onEvent?.({ type: 'desync', tick, epoch });
    const verified = tick - HASH_INTERVAL;
    if (this.side === 'home') {
      const saved = rb.verifiedState(verified);
      if (saved === undefined) return; // the relay aborts on the next mismatch
      this.sendMsg(send({ t: 'snapshot', tick: verified, state: JSON.stringify(saved) }));
      rb.resyncTo(saved, verified);
      this.halted = false;
    }
  }

  // ---- outbound / stepping ----

  /** Handshake retries and heartbeat; safe to call from a throttled background timer. */
  pump(): void {
    const now = this.o.now();
    // Heartbeat + RTT probe: keeps the relay socket alive even when no input frames flow (hidden tab, lobby).
    if (!this.closed && this.state !== 'ended' && now - this.lastPingAt >= 1000) {
      this.lastPingAt = now;
      this.sendMsg(send({ t: 'ping', ts: now }));
    }
    if (this.rejoinPending && !this.closed && now - this.lastHandshakeAt >= RESEND_MS) this.sendHello();
    if (this.wantRematch && this.state === 'finished' && !this.closed && !this.rejoinPending && now - this.lastRematchAt >= 500) {
      this.lastRematchAt = now;
      this.sendMsg(send({ t: 'rematch' }));
    }
    // A closed transport cannot answer: never retry the handshake into it (hard refusal, e.g. relay 404).
    if (!this.closed && !this.rb && (this.state === 'connecting' || this.state === 'lobby') && now - this.lastHandshakeAt >= RESEND_MS) {
      this.lastHandshakeAt = now;
      if (this.state === 'connecting') this.sendHello();
      else if (this.wantReady && (this.lobby === null || this.pendingReady !== null)) this.sendMsg(send({ t: 'ready', ready: this.desiredReady }));
    }
    if (this.rb && (this.state === 'playing' || this.state === 'finished') && now - this.lastSendAt >= 100) this.sendInputs();
    // The result message can be lost on an unreliable transport: repeat it until the relay ends the match.
    if (this.state === 'finished' && this.resultMsg && !this.endInfo && now - this.lastResultAt >= 500) {
      this.lastResultAt = now;
      this.sendMsg(this.resultMsg);
    }
  }

  private sendInputs(): void {
    const rb = this.rb;
    if (!rb) return;
    this.lastSendAt = this.o.now();
    this.sendMsg(send({ t: 'in', frames: rb.outFrames(), ack: rb.contiguous(rb.peer), tick: rb.tick, adv: Math.round(rb.localDiff * 100) / 100 }));
  }

  /** One fixed tick slot. Sends the latest inputs every call (redundancy covers loss). */
  step(): AdvanceResult {
    const rb = this.rb;
    if (!rb || this.state !== 'playing') return 'finished';
    if (this.halted) {
      this.sendInputs();
      return 'stalled';
    }
    // Reconnect catch-up: replay the relay's log quickly instead of at real-time pace.
    const behind = rb.knownThrough() - rb.tick;
    let r: AdvanceResult = 'stepped';
    const n = behind > 30 ? CATCH_UP_TICKS : 1;
    for (let i = 0; i < n; i++) {
      r = rb.advance();
      if (r !== 'stepped') break;
    }
    if (r === 'stalled') this.stats.stalledSlots++;
    if (r === 'throttled') this.stats.throttledSlots++;
    for (const h of rb.takeHashes()) this.sendMsg(send({ t: 'hash', tick: h.tick, h: h.h, e: this.epoch }));
    this.sendInputs();
    if (rb.sim.finished && !this.resultSent && rb.authoritative >= rb.tick) {
      this.resultSent = true;
      this.state = 'finished';
      this.resultMsg = send({ t: 'result', tick: rb.tick, h: rb.sim.hash() });
      this.lastResultAt = this.o.now();
      this.sendMsg(this.resultMsg);
    }
    return r;
  }
}
