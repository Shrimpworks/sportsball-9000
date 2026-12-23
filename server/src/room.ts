// One Durable Object per room code: a thin input-forwarding relay (RelayCore in 'rollback' mode).
// Standard (non-hibernating) WebSockets and a 20 ms process timer: a match sends ~60 msgs/s anyway, so it could
// not hibernate mid-match. Hardening: per-connection message size and rate guard, lobby timeout, max match
// length, Gate bookkeeping (connection leases, match counter, daily cap) and cleanup alarm. Exactly two seats
// (a third client is refused by RelayCore). Nothing here knows the sim: the room adopts the first client's
// build identity, so a deploy never needs the game code.

import { DEFAULT_DIFFICULTY, PRESETS } from '../../src/game/config';
import { ClientFrames } from './client-frames';
import { HASH_INTERVAL } from '../../src/net/protocol';
import { isValidRoomCode } from '../../src/net/room-code';
import { RelayCore } from '../../src/net/relay-core';
import type { Transport } from '../../src/net/transport';
import { type Env, environmentOf, type Limits, parseLimits } from './config';
import { ConnectionGuard } from './guard';
import type { GateCommand } from './gate';

class SocketTransport implements Transport {
  readonly kind = 'do-websocket';
  private onMsg: (m: string) => void = () => {};
  private onCls: () => void = () => {};
  private closedNotified = false;
  private sendFailed = false;
  private readonly deadline: ReturnType<typeof setTimeout>;

  constructor(
    private ws: WebSocket,
    guard: ConnectionGuard,
    room: string,
    expectedSnapshot: (from: Transport) => number | null,
    onViolation: (kind: string) => void,
    private readonly release: () => void,
  ) {
    const frames = new ClientFrames(room);
    ws.accept();
    this.deadline = setTimeout(() => this.close(1008, 'hello timeout'), 10_000);
    ws.addEventListener('message', (e) => {
      if (this.closedNotified) return;
      if (typeof e.data !== 'string') return this.close(1003, 'text required');
      const verdict = guard.check(e.data);
      if (verdict === 'rate' || verdict === 'too-big') {
        onViolation(verdict);
        return verdict === 'rate' ? this.close(1008, 'rate limit') : this.close(1009, 'message too large');
      }
      const large = verdict === 'large';
      const first = !frames.greeted;
      if (!frames.accept(e.data, large, expectedSnapshot(this))) {
        onViolation('invalid');
        return large ? this.close(1009, 'message too large') : this.close(1008, 'invalid message');
      }
      if (first) clearTimeout(this.deadline);
      this.onMsg(e.data);
    });
    ws.addEventListener('close', () => this.notifyClosed());
    ws.addEventListener('error', () => this.close());
  }
  private notifyClosed(): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    clearTimeout(this.deadline);
    try {
      this.onCls();
    } finally {
      this.release();
    }
  }
  send(m: string): void {
    if (this.closedNotified || this.sendFailed) return;
    try {
      this.ws.send(m);
    } catch {
      // The first joined reply is sent inside hello(). Let connect() bind the
      // seat before the close callback detaches it, even on a synchronous error.
      this.sendFailed = true;
      queueMicrotask(() => this.close());
    }
  }
  onMessage(cb: (m: string) => void): void { this.onMsg = cb; }
  onClose(cb: () => void): void { this.onCls = cb; }
  close(code = 1000, reason = ''): void {
    if (this.closedNotified) return;
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closed */
    } finally {
      this.notifyClosed();
    }
  }
}

const LOG_CAP = 512;
// Only bounded operational fields. Never serialize tokens, nested seats, room codes,
// client build strings, message bodies, result hashes or free-form failure details.
const LOG_FIELDS = new Set(['t', 'phase', 'side', 'role', 'tick', 'contig', 'epoch', 'count',
  'bytes', 'gap', 'kind', 'code', 'reason', 'winner', 'desyncs', 'awayMs', 'remainingMs']);

const ALARM_EVERY_MS = 60_000;

export class Room {
  /** Recent room events. Kept across relay resets (a room closes when empty) for post-match debugging (staging). */
  private events: Record<string, unknown>[] = [];
  private relay: RelayCore | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sockets = 0;
  private code = '';
  private readonly limits: Limits;
  /** Last known Gate verdict: true once the daily match cap is reached (refreshes in the lobby). */
  private busy = false;
  private lastPhase = '';
  private phaseSince = 0;
  private lastCheckAt = 0;

  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {
    this.limits = parseLimits(env);
  }

  private note(type: string, data: Record<string, unknown>): void {
    const entry: Record<string, unknown> = { type, w: Date.now() };
    for (const [key, value] of Object.entries(data)) {
      if (LOG_FIELDS.has(key) && (typeof value === 'number' || typeof value === 'boolean' ||
        (typeof value === 'string' && value.length <= 64))) entry[key] = value;
    }
    if (environmentOf(this.env) !== 'production' && this.env.DEBUG_ENDPOINT === '1') {
      this.events.push(entry);
      if (this.events.length > LOG_CAP) this.events.shift();
    }
    if (['room_created', 'start', 'end', 'expire', 'room_closed'].includes(type)) console.log(JSON.stringify(entry));
  }

  private gate(cmd: GateCommand): Promise<unknown> {
    const stub = this.env.GATE.get(this.env.GATE.idFromName('gate'));
    return stub.fetch('https://gate/', { method: 'POST', body: JSON.stringify(cmd) }).then((r) => r.json()).catch(() => null);
  }

  /** Fire-and-forget Gate update that outlives the request. */
  private gateBg(cmd: GateCommand, then?: (r: unknown) => void): void {
    this.ctx.waitUntil(this.gate(cmd).then((r) => then?.(r)));
  }

  private onRelayLog(type: string, data: Record<string, unknown>): void {
    this.note(type, data);
    if (type === 'start') {
      this.gateBg({ op: 'matchStarted' }, (r) => {
        if (r && typeof r === 'object' && 'busy' in r) this.busy = !!(r as { busy: boolean }).busy;
      });
    } else if ((type === 'lobby' && data.phase === 'readyup') || (type === 'rematch_room' && data.autoStart === true)) {
      // Both players are here (or both accepted a rematch, which skips ready-up and goes straight to the countdown):
      // refresh the cap verdict so the start guard is current when the countdown ends.
      this.gateBg({ op: 'stats' }, (r) => {
        if (r && typeof r === 'object' && 'busy' in r) this.busy = !!(r as { busy: boolean }).busy;
      });
    }
  }

  /** Lobby timeout and maximum match length, checked about once a second from the process timer. */
  private checkLimits(now: number): void {
    const relay = this.relay;
    if (!relay) return;
    if (relay.phase !== this.lastPhase) {
      this.lastPhase = relay.phase;
      this.phaseSince = now;
    }
    if (now - this.lastCheckAt < 1000) return;
    this.lastCheckAt = now;
    if (relay.phase === 'lobby' && now - this.phaseSince > this.limits.lobbyTimeoutMs) relay.expire('lobby-timeout');
    else if (relay.phase === 'playing' && now - this.phaseSince > this.limits.maxMatchMs) relay.expire('match-limit');
    // A result screen (finished) or a cut-off match (ended) left open must not keep this Durable Object resident.
    else if ((relay.phase === 'finished' || relay.phase === 'ended') && now - this.phaseSince > this.limits.resultLingerMs) relay.expire('result-linger');
  }

  async fetch(request: Request): Promise<Response> {
    const r = await this.open(request);
    return r instanceof Response ? r : new Response(null, { status: 101, webSocket: r.client });
  }

  /** Everything `fetch` does, returning the client socket instead of the 101 response (so tests can run in Node). */
  async open(request: Request): Promise<Response | { client: WebSocket }> {
    const url = new URL(request.url);
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    if (url.pathname.startsWith('/debug/')) {
      if (environmentOf(this.env) === 'production' || this.env.DEBUG_ENDPOINT !== '1' ||
          request.headers.get('x-arena-debug') !== '1' || url.pathname !== `/debug/${this.code}/log`)
        return new Response(null, { status: 404 });
      const body = this.events.map((e) => JSON.stringify(e)).join('\n') + (this.events.length ? '\n' : '');
      return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
    }
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const code = url.pathname.split('/').pop() ?? '';
    if (!isValidRoomCode(code) || url.pathname !== '/ws/' + code || (this.code && this.code !== code)) return new Response('bad room code', { status: 400 });
    const connId = request.headers.get('x-arena-conn');
    if (!connId) return new Response(null, { status: 403 });
    this.code = code;
    if (request.headers.get('x-arena-busy') === '1') this.busy = true;
    if (!this.relay) {
      this.lastPhase = '';
      this.relay = new RelayCore({
        now: () => Date.now(),
        simVersion: null,
        roomCode: code,
        mode: 'rollback',
        readyUp: { deadlineMs: 15_000, countdownMs: 3_000 },
        // DEV MODE 'match'-scope settings: staging and local development only, never production (docs/dev-mode.md).
        devParams: environmentOf(this.env) !== 'production' && this.env.DEBUG_ENDPOINT === '1',
        startGuard: () => !this.busy,
        onLog: (type, data) => this.onRelayLog(type, data),
        makeParams: () => {
          const seed = crypto.getRandomValues(new Uint32Array(1))[0]! >>> 0;
          return { seed, preset: PRESETS[seed % PRESETS.length]!.id, difficulty: { home: DEFAULT_DIFFICULTY, away: DEFAULT_DIFFICULTY }, inputDelay: 2 }; // a host that sent no level (older client)
        },
      });
      this.note('room_created', {});
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const guard = new ConnectionGuard({ ...this.limits, now: () => Date.now() });
    const transport = new SocketTransport(
      server, guard, code,
      from => this.relay?.allowsLargeSnapshot(from) && this.relay.lastDesync
        ? this.relay.lastDesync.tick - HASH_INTERVAL : null,
      kind => this.note('refused_limit', { kind }),
      () => {
        this.gateBg({ op: 'release', connId });
        if (--this.sockets === 0) this.closeRoom();
      },
    );
    this.sockets++;
    this.relay.connect(transport);
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.relay?.process();
        this.checkLimits(Date.now());
      }, 20);
    }
    // Safety net: if the close events are ever missed, the alarm still frees the room and its Gate leases.
    void this.ctx.storage.setAlarm(Date.now() + ALARM_EVERY_MS);
    return { client };
  }

  private closeRoom(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.relay = null; // the room closes when empty
    this.note('room_closed', {});
    // The Gate removes the room atomically with its last lease, including overlapping reconnects.
  }

  /**
   * Safety net for missed close events and a stuck timer: runs the SAME per-phase limit check as the process timer
   * (so it can never cut a healthy lobby, match or result screen short) and re-arms itself while sockets remain.
   */
  async alarm(): Promise<void> {
    if (this.sockets <= 0 || !this.relay) {
      if (this.relay) this.closeRoom();
      return;
    }
    this.lastCheckAt = 0; // do not let the once-a-second throttle skip this check
    this.checkLimits(Date.now());
    if (this.relay && this.sockets > 0) void this.ctx.storage.setAlarm(Date.now() + ALARM_EVERY_MS);
  }
}
