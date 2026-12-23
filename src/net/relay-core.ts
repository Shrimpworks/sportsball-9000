// Relay core (lead): the room logic shared by the Cloudflare Durable Object (Phase 2), a Node
// ws fallback and the tests. Pure: time comes from `now()`, I/O through Transport. It
// - assigns seats (first = home, second = away) and reconnects by token,
// - SEQUENCES input: tick T is confirmed once both inputs are held, or filled with NEUTRAL input
//   after the tick's deadline (AFK, blurred or dropped players are NOT autopiloted),
// - stores the confirmed log (reconnect = replay), compares state hashes and drives resync,
// - forfeits a seat that stays gone longer than `forfeitMs`.

import {
  HASH_INTERVAL,
  type ClientMessage,
  type ConfTick,
  type DevParams,
  type JoinRefusal,
  type MatchParams,
  NEUTRAL_CODE,
  PROTOCOL_VERSION,
  parseMessage,
  send,
  TICK_MS,
} from './protocol';
import type { Difficulty, Team } from '../game/types';
import { isAiStyle } from '../game/ai-style';
import type { Transport } from './transport';

export type RelayOptions = {
  now: () => number;
  /** Build identity the room accepts; null = adopt the first client's (the worker need not bundle the sim). */
  simVersion: string | null;
  roomCode: string;
  /** Chosen when the match starts (seed, preset, difficulty, input delay). */
  makeParams: () => MatchParams;
  /**
   * Time after a tick's schedule before a missing input is filled with neutral. It must exceed
   * about 3x the one-way client-relay latency (the first tick is confirmed after two hops and
   * stepped after a third) or a healthy but distant player gets filled. Phase 2 should adapt it
   * from measured RTT.
   */
  slackMs?: number;
  /** Delay between `start` and tick 0's schedule (covers delivery of `start`). */
  startGraceMs?: number;
  forfeitMs?: number;
  heartbeatMs?: number;
  /**
   * 'lockstep' (default): the relay sequences ticks. 'rollback': clients predict; the relay only
   * forwards input frames (carrying its authoritative value), fills neutral input for a player
   * silent for more than `fillLagTicks`, stores the log for reconnect, and arbitrates hashes.
   */
  mode?: 'lockstep' | 'rollback';
  /** Rollback mode: fill a seat that sent no NEW input for this long while the other player is waiting. */
  fillAfterMs?: number;
  /** Ticks left unfilled behind the other player's progress when filling (so a recovering player is not clipped). */
  fillKeepTicks?: number;
  /** Rollback mode: abort when a desync gets no snapshot within this time. */
  resyncTimeoutMs?: number;
  /**
   * Ready-up waiting room (rollback rooms): when both seats are present the match starts after
   * `deadlineMs` no matter what, or `countdownMs` after both players are ready (never later than the
   * deadline). `false` (default): the legacy behaviour, start as soon as both seats sent `ready`.
   */
  readyUp?: { deadlineMs: number; countdownMs: number } | false;
  /**
   * Called right before a match would start (including rematches). Return false to refuse it (the daily match
   * cap): both players get a `busy` error and the room closes. Default: always allowed.
   */
  startGuard?: () => boolean;
  /**
   * DEV MODE: accept the host's 'match'-scope dev settings (`hello.dev`) and put them in the start params. Only a
   * staging or development relay sets this; otherwise they are ignored (stripped), and a normal match never has them.
   */
  devParams?: boolean;
  /** DEV diagnostics: structured room events (joins, fills, hash results, end reasons). Never affects behaviour. */
  onLog?: (type: string, data: Record<string, unknown>) => void;
};

type Seat = {
  side: Team;
  token: string;
  transport: Transport | null;
  ready: boolean;
  lastSeen: number;
  goneAt: number | null;
  /** Number of confirmed ticks the client reports holding. */
  ack: number;
  /** Highest count the relay has already pushed to this seat, and when. */
  pushed: number;
  pushedAt: number;
  frames: Map<number, number>;
  result: string | null;
  /** Set by the first `in` after `start` (the client is running). */
  started: boolean;
  startSentAt: number;
  /** Rollback mode: authoritative input by tick (real or neutral fill) and the first missing tick. */
  got: Map<number, number>;
  contig: number;
  lastResendAt: number;
  /** Last time a NEW tick was accepted from this seat (rollback silent-seat detection). */
  lastRealAt: number;
  /** True once this seat has been disconnected (its next start is a resume). */
  goneBefore: boolean;
  /** Asked for a rematch after a finished match. */
  rematch: boolean;
};

export type RelayPhase = 'lobby' | 'playing' | 'finished' | 'ended';

const other = (t: Team): Team => (t === 'home' ? 'away' : 'home');
const WINDOW = 512; // accept inputs at most this many ticks ahead of the sequencer
const CONF_CHUNK = 256;

export class RelayCore {
  phase: RelayPhase = 'lobby';
  readonly log: ConfTick[] = [];
  params: MatchParams | null = null;
  /** Counters for tests and monitoring. */
  stats = { malformed: 0, filled: { home: 0, away: 0 }, desyncs: 0 };
  endReason: { reason: 'forfeit' | 'abort' | 'finished'; winner: Team | null } | null = null;

  private version: string | null;
  private seats: Seat[] = [];
  private t0 = 0;
  private hashes = new Map<number, Partial<Record<Team, string>>>();
  private epoch = 0;
  private endedAt = 0;
  private endResentAt = 0;
  private desyncAt: number | null = null;
  /** The most recent hash mismatch (tick and both hashes), for diagnostics. */
  lastDesync: { tick: number; home: string; away: string } | null = null;
  private tokenCounter = 0;
  private readonly o: Required<RelayOptions>;

  constructor(options: RelayOptions) {
    if (options.slackMs !== undefined && options.slackMs <= 0) throw new Error('slackMs must be > 0 (a zero deadline neutral-fills every input)');
    if (options.fillAfterMs !== undefined && options.fillAfterMs < 100) throw new Error('fillAfterMs must be >= 100 ms');
    this.version = options.simVersion;
    this.o = {
      slackMs: 400,
      startGraceMs: 0,
      forfeitMs: 30_000,
      heartbeatMs: 5_000,
      mode: 'lockstep',
      fillAfterMs: 500,
      fillKeepTicks: 4,
      resyncTimeoutMs: 3000,
      onLog: () => {},
      readyUp: false,
      startGuard: () => true,
      devParams: false,
      ...options,
    };
  }

  private rlog(type: string, data: Record<string, unknown> = {}): void {
    this.o.onLog(type, { t: this.o.now(), room: this.o.roomCode, phase: this.phase, ...data });
  }
  private nextSummary: Record<Team, number> = { home: 120, away: 120 };
  // ready-up lobby state
  private lobbyN = 0;
  private bothAt: number | null = null;
  private countdownAt: number | null = null; // when the kickoff countdown began (both ready)
  private lobbySentAt = -1e9;
  private lobbyKey = '';
  /** Room setting from the host's hello: AI level of the 8 non-human athletes (null = the server default). */
  private roomAi: Difficulty | null = null;
  /** DEV MODE: the host's 'match'-scope dev settings (null = none; always null when `devParams` is off). */
  private roomDev: DevParams | null = null;
  /** Token of the seat that was CREATED as host (sides swap on a rematch, and a `role` claim proves nothing). */
  private hostToken: string | null = null;

  /** Attach a new connection (a socket just opened). The first message must be `hello`. */
  connect(transport: Transport): void {
    let seat: Seat | null = null;
    let bound = false;
    transport.onMessage((raw) => {
      const m = parseMessage(raw);
      if (!m) {
        this.stats.malformed++;
        if (this.stats.malformed <= 20) this.rlog('malformed', { n: this.stats.malformed, len: raw.length });
        return;
      }
      if (!bound) {
        if (m.t !== 'hello') return;
        seat = this.hello(transport, m);
        bound = seat !== null;
        return;
      }
      if (seat && seat.transport === transport) this.handle(seat, m as ClientMessage);
    });
    transport.onClose(() => {
      if (seat && seat.transport === transport) this.dropped(seat, 'socket closed');
    });
  }

  /** Drive the relay: call about every 10-20 ms (a DO alarm or setInterval). */
  process(): void {
    const now = this.o.now();
    this.lobbyTick(now);
    // The end notice is repeated for a few seconds so a lossy (non-TCP) transport still delivers it.
    if (this.endReason && now - this.endedAt < 5000 && now - this.endResentAt >= 500) {
      this.endResentAt = now;
      for (const s of this.seats) s.transport?.send(send({ t: 'end', reason: this.endReason.reason, winner: this.endReason.winner }));
    }
    if (this.phase === 'finished') {
      // Result screens ping every second: a silent one is a dead socket, so the other player is told the opponent left
      // (and a Rematch click cannot sit on "Waiting for opponent" until the room's linger timeout).
      for (const s of this.seats) {
        if (s.transport && now - s.lastSeen > this.o.heartbeatMs) {
          const t = s.transport;
          this.dropped(s, `no message for >${this.o.heartbeatMs} ms (result screen)`);
          t.close();
        }
      }
    }
    if (this.phase === 'playing') {
      for (const s of this.seats) {
        if (s.transport && now - s.lastSeen > this.o.heartbeatMs) {
          const t = s.transport;
          this.dropped(s, `no message for >${this.o.heartbeatMs} ms`);
          t.close();
        }
      }
      for (const s of this.seats) {
        if (s.transport && !s.started && now - s.startSentAt >= 200 && this.params) {
          s.startSentAt = now;
          const resume = this.o.mode === 'rollback' ? this.log.length > 0 || s.goneBefore : s.pushed > 0;
          s.transport.send(send({ t: 'start', params: this.params, resume, side: s.side }));
          if (resume && this.o.mode === 'rollback') this.sendLog(s);
        }
      }
      if (this.o.mode === 'rollback') {
        this.fillSilent(now);
        if (this.desyncAt !== null && now - this.desyncAt > this.o.resyncTimeoutMs) {
          this.desyncAt = null;
          this.finish('abort', null, `no snapshot within ${this.o.resyncTimeoutMs} ms of desync`);
        }
      } else this.sequence(now);
      for (const s of this.seats) {
        if (s.goneAt !== null && now - s.goneAt > this.o.forfeitMs && this.phase === 'playing') {
          this.finish('forfeit', other(s.side), `${s.side} gone >${this.o.forfeitMs} ms`);
        }
      }
      if (this.o.mode !== 'rollback') this.push(now);
    }
  }

  // ---- connection handling ----

  private hello(transport: Transport, m: Extract<ClientMessage, { t: 'hello' }>): Seat | null {
    const reply = (code: 'version' | 'full' | 'room', message: string, reason?: JoinRefusal) => {
      this.rlog('hello_reject', { code, reason: reason ?? null, message, token: m.token, build: m.simVersion, role: m.role ?? null, expectedBuild: this.version });
      transport.send(send({ t: 'error', code, message, ...(reason ? { reason } : {}) }));
      transport.close();
      return null;
    };
    // A finished or aborted room: a player who LEFT it and comes back (known token) returns it to the lobby (below).
    // A NEW person (unknown token) is told the match has ended; they never reset the room, which used to close the
    // remaining player's socket. Only an EMPTY old room (nobody connected) is reset, for a new host reusing the code.
    // (After a forfeit or abort the room stays as it is: a returning player must not wipe the winner's screen.)
    const known = this.seats.find((s) => s.token === m.token);
    // A result screen reconnecting (its socket dropped): only into the finished match it is showing. Anything else
    // (the room was reset or closed, or a new match runs) is refused, and the client tells its player the room closed.
    if (m.rejoin === 'result' && (this.phase !== 'finished' || !known)) return reply('room', 'that match is over');
    if ((this.phase === 'finished' || this.phase === 'ended') && !known) {
      const here = this.present().length;
      // Both players are still on the result screen (a rematch is possible): a third person must not wipe it.
      if (here >= 2) return reply('full', 'room is full', 'two-players');
      if (here === 0 && m.role !== 'guest') this.resetRoom();
      else return reply('room', 'that match has ended', 'ended');
    }
    // A player who LEFT a finished room and comes back: keep both seats and the other player's socket, return the
    // room to the ready-up lobby (no side swap, AI level kept) so the other player's client follows via `lobby`.
    // (Not conditional on the old socket being closed: a reload's new hello can beat the old socket's close, and a result
    // screen that merely lost its socket says so with `rejoin: 'result'`, so a plain hello for a known token IS the
    // player coming back.)
    // A result screen that only lost its socket (`rejoin: 'result'`) keeps the finished match and the rematch handshake.
    const rejoinAfterFinish = this.phase === 'finished' && !!known && m.rejoin !== 'result';
    if (this.version !== null && m.simVersion !== this.version) return reply('version', 'build mismatch');
    if (m.room !== this.o.roomCode) return reply('room', 'wrong room');
    const now = this.o.now();
    let seat = this.seats.find((s) => s.token === m.token) ?? null;
    if (seat) {
      const old = seat.transport;
      seat.transport = transport;
      this.rlog('rejoin', { side: seat.side, token: seat.token, build: m.simVersion, awayMs: seat.goneAt === null ? 0 : now - seat.goneAt, replacedLiveSocket: !!old && old !== transport });
      seat.goneAt = null;
      seat.lastSeen = now;
      if (old && old !== transport) old.close();
    } else {
      if (this.phase !== 'lobby') return reply('full', 'a match is in progress', 'in-match');
      if (this.seats.length >= 2) return reply('full', 'room is full', 'two-players');
      // Nobody hosts this code (a typo, or a room that closed): a guest must not sit alone in an empty waiting room.
      if (m.role === 'guest' && this.seats.length === 0) return reply('room', 'no room with that code', 'not-found');
      const wanted = m.role === 'host' ? 'home' : m.role === 'guest' ? 'away' : this.seats.length === 0 ? 'home' : 'away';
      if (this.seats.some((s) => s.side === wanted)) return reply('full', `the ${m.role ?? wanted} seat is taken`);
      // Only an accepted seat can establish the build for a new room.
      this.version ??= m.simVersion;
      seat = {
        side: wanted,
        token: m.token || `t${++this.tokenCounter}`,
        transport,
        ready: false,
        lastSeen: now,
        goneAt: null,
        ack: 0,
        pushed: 0,
        pushedAt: -1e9,
        frames: new Map(),
        result: null,
        started: false,
        startSentAt: -1e9,
        got: new Map(),
        contig: 0,
        lastResendAt: -1e9,
        lastRealAt: 0,
        goneBefore: false,
        rematch: false,
      };
      if (m.role === 'host') this.hostToken = seat.token;
      this.seats.push(seat);
    }
    if (m.ai && this.phase === 'lobby' && this.hostToken !== null && m.token === this.hostToken) {
      if (m.ai !== this.roomAi) this.rlog('room_ai', { ai: m.ai });
      this.roomAi = m.ai; // only the seat created as host may set it; anyone else's `ai` is ignored
    }
    if (m.dev && this.phase === 'lobby' && this.hostToken !== null && m.token === this.hostToken) {
      if (!this.o.devParams) this.rlog('dev_params_stripped', { keys: Object.keys(m.dev) });
      else {
        const dev = Object.keys(m.dev).length > 0 ? { ...m.dev } : null;
        if (JSON.stringify(dev) !== JSON.stringify(this.roomDev)) this.rlog('room_dev', { dev });
        this.roomDev = dev;
      }
    }
    if (rejoinAfterFinish) this.rematchRoom(false);
    this.membershipChanged(now);
    const peer = this.seats.find((s) => s !== seat);
    this.rlog('join', { side: seat.side, token: seat.token, build: m.simVersion, role: m.role ?? null, peerPresent: !!peer?.transport });
    transport.send(send({ t: 'joined', side: seat.side, token: seat.token, peer: !!peer?.transport }));
    peer?.transport?.send(send({ t: 'peer', state: 'back', side: seat.side }));
    this.lobbyTick(now, true);
    if (this.phase === 'finished') this.broadcastRematch(); // a result screen back from a dropped socket learns who asked
    if (this.phase === 'playing' && this.params) {
      // Reconnect: restart the client from the stored setup and replay the confirmed log.
      transport.send(send({ t: 'start', params: this.params, resume: true, side: seat.side }));
      seat.ack = 0;
      seat.pushed = 0;
      seat.pushedAt = -1e9;
      seat.started = false;
      seat.startSentAt = now;
      if (this.o.mode === 'rollback') this.sendLog(seat);
    }
    return seat;
  }

  private dropped(seat: Seat, reason: string): void {
    this.rlog('leave', { side: seat.side, token: seat.token, reason, contig: seat.contig });
    seat.transport = null;
    seat.ready = false;
    seat.goneBefore = true;
    if (this.phase === 'playing') {
      seat.goneAt = this.o.now();
      this.seatOther(seat)?.transport?.send(send({ t: 'peer', state: 'gone', side: seat.side }));
    } else if (this.phase === 'finished' || this.phase === 'ended') {
      // Full time (or abort): tell the other player the opponent left, so the result screen can drop Rematch.
      seat.rematch = false;
      this.seatOther(seat)?.transport?.send(send({ t: 'peer', state: 'gone', side: seat.side }));
      this.broadcastRematch();
    } else if (this.phase === 'lobby') {
      this.seats = this.seats.filter((s) => s !== seat);
      this.membershipChanged(this.o.now());
      this.lobbyTick(this.o.now(), true);
      // An empty lobby forgets the build identity it adopted (a rebuilt client must be able to join).
      if (this.seats.length === 0) {
        this.version = this.o.simVersion;
        this.roomAi = null;
        this.roomDev = null;
        this.hostToken = null;
      }
    }
  }

  private seatOther(seat: Seat): Seat | undefined {
    return this.seats.find((s) => s !== seat);
  }

  private handle(seat: Seat, m: ClientMessage): void {
    const now = this.o.now();
    seat.lastSeen = now;
    switch (m.t) {
      case 'hello': {
        // A repeated hello means our `joined` reply was lost: answer it again.
        const peer = this.seatOther(seat);
        this.rlog('hello_repeat', { side: seat.side });
        seat.transport?.send(send({ t: 'joined', side: seat.side, token: seat.token, peer: !!peer?.transport }));
        break;
      }
      case 'ready': {
        const flag = m.ready ?? true;
        if (this.o.readyUp) {
          // Waiting room: a toggle until the kickoff countdown runs. Idempotent (the client may repeat it).
          if (this.phase === 'lobby' && this.countdownAt === null) {
            if (seat.ready !== flag) this.rlog('ready', { side: seat.side, ready: flag });
            seat.ready = flag;
          }
          this.lobbyTick(now, true);
          break;
        }
        seat.ready = true;
        this.rlog('ready', { side: seat.side });
        if (this.phase === 'lobby' && this.seats.length === 2 && this.seats.every((s) => s.ready && s.transport)) this.start();
        break;
      }
      case 'in': {
        if (this.phase !== 'playing') break;
        if (this.o.mode === 'rollback') {
          this.rollbackIn(seat, m);
          break;
        }
        seat.started = true;
        seat.ack = Math.max(seat.ack, Math.min(m.ack, this.log.length));
        for (const [tick, code] of m.frames) {
          if (tick >= this.log.length && tick < this.log.length + WINDOW && !seat.frames.has(tick)) seat.frames.set(tick, code);
        }
        this.sequence(now);
        this.push(now);
        break;
      }
      case 'hash':
        if (this.phase === 'playing') this.onHash(seat, m.tick, m.h, m.e);
        break;
      case 'snapshot':
        // Rollback rooms: only the home seat's answer to an open desync is forwarded (it is the one large message in the
        // protocol); anything else, at any size, is dropped instead of being relayed to the other player.
        if (this.o.mode === 'rollback' && (this.desyncAt === null || seat.side !== 'home')) {
          this.rlog('snapshot_ignored', { from: seat.side, unsolicited: this.desyncAt === null });
          break;
        }
        this.rlog('snapshot', { from: seat.side, tick: m.tick, bytes: m.state.length });
        this.desyncAt = null;
        this.seatOther(seat)?.transport?.send(send({ t: 'snapshot', tick: m.tick, state: m.state }));
        break;
      case 'result': {
        if (this.phase !== 'playing') break; // a late result of an earlier match must not poison the next one
        seat.result = `${m.tick}:${m.h}`;
        this.rlog('result', { side: seat.side, tick: m.tick, h: m.h });
        const peer = this.seatOther(seat);
        if (this.phase === 'playing' && peer?.result) {
          this.finish(seat.result === peer.result ? 'finished' : 'abort', null, seat.result === peer.result ? 'results match' : `result mismatch ${seat.result} vs ${peer.result}`);
        }
        break;
      }
      case 'ping':
        seat.transport?.send(send({ t: 'pong', ts: m.ts }));
        break;
      case 'rematch':
        if (this.phase === 'finished' && this.o.readyUp) {
          if (!seat.rematch) this.rlog('rematch', { side: seat.side });
          seat.rematch = true;
          this.broadcastRematch();
          if (this.seats.length === 2 && this.seats.every((s) => s.rematch && s.transport)) this.rematchRoom(true, true);
        }
        break;
      case 'leave': {
        const transport = seat.transport; // dropped detaches the seat before the close callback
        this.dropped(seat, 'client sent leave');
        transport?.close();
        break;
      }
      default:
        break;
    }
  }

  /** Back to a fresh lobby (used when a new player arrives at a finished or aborted room). */
  resetRoom(): void {
    for (const s of this.seats) {
      const t = s.transport;
      s.transport = null;
      t?.close();
    }
    this.rlog('reset_room', {});
    this.roomAi = null;
    this.roomDev = null;
    this.hostToken = null;
    this.bothAt = null;
    this.countdownAt = null;
    this.lobbyKey = '';
    this.seats = [];
    this.nextSummary = { home: 120, away: 120 };
    this.log.length = 0;
    this.hashes.clear();
    this.epoch = 0;
    this.desyncAt = null;
    this.lastDesync = null;
    this.params = null;
    this.endReason = null;
    this.phase = 'lobby';
    this.version = this.o.simVersion;
    this.stats = { malformed: this.stats.malformed, filled: { home: 0, away: 0 }, desyncs: 0 };
  }

  // ---- rematch ----

  private broadcastRematch(): void {
    const want = { home: !!this.seats.find((s) => s.side === 'home')?.rematch, away: !!this.seats.find((s) => s.side === 'away')?.rematch };
    for (const s of this.seats) s.transport?.send(send({ t: 'rematch', want }));
  }

  /**
   * Back to the lobby for another match (fresh seed on the next start, the host's AI level kept).
   * - Both players asked for a rematch (`swapSides`, `autoStart`): the players SWAP sides (home <-> away) and the room
   *   goes straight into the kickoff countdown with both seats ready. Nobody readies up again; the match starts
   *   `countdownMs` later through the same `start` message as the first match.
   * - A player came back to a finished room: same sides, the normal ready-up lobby.
   */
  private rematchRoom(swapSides: boolean, autoStart = false): void {
    const now = this.o.now();
    for (const s of this.seats) if (swapSides) s.side = other(s.side);
    this.rlog('rematch_room', { swapped: swapSides, autoStart, sidesAfterSwap: this.seats.map((s) => ({ token: s.token, side: s.side })) });
    for (const s of this.seats) {
      s.ready = autoStart;
      s.ack = 0;
      s.pushed = 0;
      s.pushedAt = -1e9;
      s.frames = new Map();
      s.result = null;
      s.started = false;
      s.startSentAt = -1e9;
      s.got = new Map();
      s.contig = 0;
      s.lastResendAt = -1e9;
      s.lastRealAt = now;
      s.goneBefore = false;
      s.goneAt = null;
      s.rematch = false;
    }
    this.log.length = 0;
    this.hashes.clear();
    this.epoch = 0;
    this.desyncAt = null;
    this.lastDesync = null;
    this.params = null;
    this.endReason = null;
    this.nextSummary = { home: 120, away: 120 };
    this.stats = { malformed: this.stats.malformed, filled: { home: 0, away: 0 }, desyncs: 0 };
    this.phase = 'lobby';
    this.bothAt = this.present().length === 2 ? now : null;
    this.countdownAt = autoStart && this.bothAt !== null ? now : null;
    this.lobbyKey = '';
    this.lobbyTick(now, true);
  }

  /** Tell everyone present why the room is closing, then reset it (closes their sockets). */
  private closeWithError(code: 'busy' | 'timeout', message: string): void {
    for (const s of this.seats) s.transport?.send(send({ t: 'error', code, message }));
    this.resetRoom();
  }

  /**
   * Close the room from outside: a lobby nobody started or a result screen left open too long (friendly error, sockets
   * closed), or a match past its time limit (abort).
   */
  expire(kind: 'lobby-timeout' | 'match-limit' | 'result-linger'): void {
    this.rlog('expire', { kind });
    if (kind === 'lobby-timeout' && this.phase === 'lobby') this.closeWithError('timeout', 'Nobody started a match in time, so the room was closed.');
    else if (kind === 'match-limit' && this.phase === 'playing') this.finish('abort', null, 'match time limit');
    else if (kind === 'result-linger' && (this.phase === 'finished' || this.phase === 'ended')) this.closeWithError('timeout', 'The room was idle for too long, so it was closed.');
  }

  /** May this connection send a large `snapshot` right now? Only the home seat, only while a desync awaits its snapshot. */
  allowsLargeSnapshot(transport: Transport): boolean {
    const seat = this.seats.find((s) => s.transport === transport);
    return this.o.mode === 'rollback' && this.desyncAt !== null && seat?.side === 'home';
  }

  // ---- ready-up waiting room ----

  private present(): Seat[] {
    return this.seats.filter((s) => s.transport);
  }

  /** Someone joined, rejoined or left: ready flags reset and the 15 s auto-start restarts. */
  private membershipChanged(now: number): void {
    if (!this.o.readyUp || this.phase !== 'lobby') return;
    for (const s of this.seats) s.ready = false;
    this.countdownAt = null;
    this.bothAt = this.present().length === 2 ? now : null;
    this.lobbyKey = ''; // force a snapshot
  }

  /** Authoritative timer and snapshots. Deadlines are relative ms in the messages (no clock sync needed). */
  private lobbyTick(now: number, force = false): void {
    const ru = this.o.readyUp;
    if (!ru || this.phase !== 'lobby') return;
    const here = this.present();
    const both = here.length === 2;
    if (both && this.bothAt === null) this.bothAt = now;
    if (!both) {
      this.bothAt = null;
      this.countdownAt = null;
    }
    const deadline = this.bothAt === null ? null : this.bothAt + ru.deadlineMs;
    if (both && this.countdownAt === null && here.every((s) => s.ready)) this.countdownAt = now;
    const startAt = !both || deadline === null ? null : Math.min(deadline, this.countdownAt === null ? deadline : this.countdownAt + ru.countdownMs);
    if (startAt !== null && now >= startAt && !this.o.startGuard()) {
      this.rlog('refused_busy', {});
      this.closeWithError('busy', 'The servers are busy right now. Please try again later.');
      return;
    }
    if (startAt !== null && now >= startAt) {
      this.rlog('lobby_start', { by: this.countdownAt !== null && this.countdownAt + ru.countdownMs <= deadline! ? 'all ready' : 'deadline', ready: Object.fromEntries(this.seats.map((s) => [s.side, s.ready])) });
      this.start();
      return;
    }
    const home = this.seats.find((s) => s.side === 'home');
    const away = this.seats.find((s) => s.side === 'away');
    const seatView = (s: Seat | undefined) => ({ present: !!s?.transport, ready: !!s?.transport && s.ready });
    const phase = !both ? 'waiting' : this.countdownAt !== null ? 'countdown' : 'readyup';
    const key = `${phase}|${seatView(home).present}${seatView(home).ready}|${seatView(away).present}${seatView(away).ready}`;
    if (!force && key === this.lobbyKey && now - this.lobbySentAt < 1000) return;
    if (key !== this.lobbyKey) this.rlog('lobby', { phase, home: seatView(home), away: seatView(away), remainingMs: deadline === null ? 0 : Math.max(0, deadline - now) });
    this.lobbyKey = key;
    this.lobbySentAt = now;
    this.lobbyN++;
    for (const s of here) {
      s.transport?.send(
        send({
          t: 'lobby',
          n: this.lobbyN,
          phase,
          seats: { home: seatView(home), away: seatView(away) },
          remainingMs: deadline === null ? 0 : Math.max(0, Math.round(deadline - now)),
          ...(phase === 'countdown' && startAt !== null ? { startsInMs: Math.max(0, Math.round(startAt - now)) } : {}),
          you: s.side,
          ...(this.roomAi ? { ai: this.roomAi } : {}),
          ...(this.roomDev ? { dev: this.roomDev } : {}),
        }),
      );
    }
  }

  // ---- match lifecycle ----

  private start(): void {
    this.params = this.o.makeParams();
    if (this.roomAi) this.params = { ...this.params, difficulty: { home: this.roomAi, away: this.roomAi } };
    if (this.roomDev) {
      this.params = { ...this.params, dev: { ...this.roomDev } };
      // The DEV menu's AI style (MatchParams.aiStyle, both sides; omitted when standard). Only a staging/dev
      // relay ever has roomDev, so a production match never gets it this way.
      const style = this.roomDev.aiStyle;
      if (isAiStyle(style) && style !== 'standard') this.params = { ...this.params, aiStyle: { home: style, away: style } };
    }
    this.phase = 'playing';
    this.bothAt = null;
    this.countdownAt = null;
    this.nextSummary = { home: 120, away: 120 };
    this.rlog('start', { params: this.params, seats: this.seats.map((s) => ({ side: s.side, token: s.token })) });
    this.t0 = this.o.now() + this.o.startGraceMs;
    for (const s of this.seats) {
      s.lastSeen = this.o.now();
      s.lastRealAt = this.o.now();
      s.started = false;
      s.startSentAt = this.o.now();
      s.transport?.send(send({ t: 'start', params: this.params, resume: false, side: s.side }));
    }
  }

  private finish(reason: 'forfeit' | 'abort' | 'finished', winner: Team | null, why = ''): void {
    this.rlog('end', { reason, winner, why, contig: Object.fromEntries(this.seats.map((s) => [s.side, s.contig])), filled: this.stats.filled, desyncs: this.stats.desyncs });
    this.phase = reason === 'finished' ? 'finished' : 'ended';
    this.endReason = { reason, winner };
    this.endedAt = this.o.now();
    this.endResentAt = this.endedAt;
    for (const s of this.seats) s.transport?.send(send({ t: 'end', reason, winner }));
  }

  // ---- sequencer ----

  private deadline(tick: number): number {
    return this.t0 + tick * TICK_MS + this.o.slackMs;
  }

  private sequence(now: number): void {
    if (this.phase !== 'playing') return;
    const [home, away] = this.bySide();
    if (!home || !away) return;
    for (;;) {
      const t = this.log.length;
      const hc = home.frames.get(t);
      const ac = away.frames.get(t);
      let fill = 0;
      if (hc === undefined || ac === undefined) {
        if (now < this.deadline(t)) break;
        if (hc === undefined) fill |= 1;
        if (ac === undefined) fill |= 2;
        if (fill & 1) this.stats.filled.home++;
        if (fill & 2) this.stats.filled.away++;
      }
      this.log.push([hc ?? NEUTRAL_CODE, ac ?? NEUTRAL_CODE, fill]);
      home.frames.delete(t);
      away.frames.delete(t);
    }
  }

  private bySide(): [Seat | undefined, Seat | undefined] {
    return [this.seats.find((s) => s.side === 'home'), this.seats.find((s) => s.side === 'away')];
  }

  /** Push confirmed ticks to each connected seat (new ticks at once; unacked ones are resent). */
  private push(now: number): void {
    for (const s of this.seats) {
      if (!s.transport) continue;
      const fresh = this.log.length > s.pushed;
      const stale = s.ack < this.log.length && now - s.pushedAt >= 100;
      if (!fresh && !stale) continue;
      const from = s.ack;
      const ticks = this.log.slice(from, from + CONF_CHUNK);
      if (ticks.length === 0) continue;
      s.transport.send(send({ t: 'conf', from, ticks }));
      s.pushed = Math.max(s.pushed, from + ticks.length);
      s.pushedAt = now;
    }
  }

  /** Rollback mode: the authoritative input log both clients must agree with (for oracle tests). */
  authoritativeLog(): ConfTick[] {
    const [home, away] = this.bySide();
    if (!home || !away) return [];
    const n = Math.min(home.contig, away.contig);
    const out: ConfTick[] = [];
    for (let t = 0; t < n; t++) out.push([home.got.get(t) ?? 0, away.got.get(t) ?? 0, 0]);
    return out;
  }

  // ---- rollback mode ----

  private rollbackIn(seat: Seat, m: Extract<ClientMessage, { t: 'in' }>): void {
    seat.started = true;
    const peer = this.seatOther(seat);
    const frames: [number, number][] = [];
    for (const [tick, code] of m.frames) {
      if (tick >= this.rbWindowEnd(seat)) continue;
      if (!seat.got.has(tick)) {
        seat.got.set(tick, code);
        seat.lastRealAt = this.o.now();
      }
      frames.push([tick, seat.got.get(tick)!]); // forward the relay's authoritative value
    }
    while (seat.got.has(seat.contig)) seat.contig++;
    while (seat.contig >= this.nextSummary[seat.side]) {
      this.nextSummary[seat.side] += 120;
      this.rlog('frames', { side: seat.side, contig: seat.contig, held: seat.got.size, peerContig: peer?.contig ?? null, sinceRealMs: this.o.now() - seat.lastRealAt, clientTick: m.tick ?? null });
    }
    // Catch-up: this client reports (ack) how many of the peer's inputs it holds contiguously; resend gaps
    // (early frames dropped before it started, or lost beyond the redundancy window).
    const now = this.o.now();
    if (peer && seat.transport && peer.contig - m.ack > 12 && now - seat.lastResendAt >= 100) {
      seat.lastResendAt = now;
      this.rlog('catchup', { to: seat.side, from: m.ack, peerContig: peer.contig, gap: peer.contig - m.ack });
      const fill: [number, number][] = [];
      for (let t = m.ack; t < Math.min(peer.contig, m.ack + 64); t++) fill.push([t, peer.got.get(t) ?? NEUTRAL_CODE]);
      seat.transport.send(send({ t: 'in', side: peer.side, frames: fill, ack: 0, echo: seat.contig }));
    }
    if (peer?.transport && frames.length > 0) {
      peer.transport.send(send({ t: 'in', side: seat.side, frames, ack: 0, echo: peer.contig, ...(m.tick !== undefined ? { tick: m.tick } : {}), ...(m.adv !== undefined ? { adv: m.adv } : {}) }));
    }
  }

  /** Inputs more than this far past the relay's schedule are ignored (garbage / clock abuse). */
  private rbWindowEnd(seat: Seat): number {
    return seat.contig + 4096;
  }

  /**
   * Neutral-fill a seat that has sent no NEW input for fillAfterMs while the other player is
   * ahead of it, up to just short of that player's progress, so the active player never waits on
   * the silent one. A healthy link delivers a new tick about every 17 ms, so only a truly absent
   * (or badly stalled) player is filled. Authority is progress-relative, not wall-clock-relative.
   */
  private fillSilent(now: number): void {
    const [home, away] = this.bySide();
    if (!home || !away) return;
    for (const [seat, ahead] of [[home, away], [away, home]] as const) {
      while (seat.got.has(seat.contig)) seat.contig++;
      while (ahead.got.has(ahead.contig)) ahead.contig++;
      if (ahead.contig <= seat.contig || now - seat.lastRealAt < this.o.fillAfterMs) continue;
      const from = seat.contig;
      const to = ahead.contig - 1 - this.o.fillKeepTicks;
      if (to < from) continue;
      for (let t = from; t <= to; t++) seat.got.set(t, NEUTRAL_CODE);
      seat.contig = to + 1;
      this.rlog('fill', { side: seat.side, from, to, count: to - from + 1, reason: 'seat silent while peer ahead', silentMs: now - seat.lastRealAt, fillAfterMs: this.o.fillAfterMs, peerContig: ahead.contig });
      for (const s of this.seats) s.transport?.send(send({ t: 'fill', side: seat.side, from, to, echo: s.contig }));
      this.stats.filled[seat.side] += to - from + 1;
    }
  }

  /** Reconnect: send the full authoritative log (both players) as `conf` chunks. */
  private sendLog(seat: Seat): void {
    const [home, away] = this.bySide();
    if (!home || !away || !seat.transport) return;
    const n = Math.min(home.contig, away.contig);
    for (let from = 0; from < n; from += CONF_CHUNK) {
      const ticks: ConfTick[] = [];
      for (let t = from; t < Math.min(n, from + CONF_CHUNK); t++) ticks.push([home.got.get(t) ?? 0, away.got.get(t) ?? 0, 0]);
      seat.transport.send(send({ t: 'conf', from, ticks }));
    }
  }

  // ---- hashes and resync ----

  private onHash(seat: Seat, tick: number, h: string, e: number): void {
    if (e !== this.epoch || tick % HASH_INTERVAL !== 0) return;
    const entry = this.hashes.get(tick) ?? {};
    entry[seat.side] = h;
    if (entry.home === undefined || entry.away === undefined) {
      this.hashes.set(tick, entry);
      return;
    }
    this.hashes.delete(tick);
    if (entry.home === entry.away) {
      this.rlog('hash_ok', { tick, epoch: this.epoch });
      return;
    }
    this.stats.desyncs++;
    this.rlog('hash_mismatch', { tick, epoch: this.epoch, home: entry.home, away: entry.away, desyncs: this.stats.desyncs });
    this.lastDesync = { tick, home: entry.home, away: entry.away };
    if (this.stats.desyncs >= 2) {
      this.finish('abort', null, 'second hash mismatch');
      return;
    }
    this.epoch++;
    this.desyncAt = this.o.now();
    this.hashes.clear();
    for (const s of this.seats) s.transport?.send(send({ t: 'desync', tick, n: this.epoch }));
  }
}

export { PROTOCOL_VERSION };
