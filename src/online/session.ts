// Play Online controller (lead). Owns the online state machine: menu -> (host | join) -> lobby ->
// match -> result (-> rematch), plus every failure path (bad code, unreachable, lost connection with a
// 30 s reconnect window, opponent gone, forfeit, version mismatch). The screens (worker C, src/ui/online.ts)
// only receive one OnlineView per frame and call OnlineActions. All I/O is injected so this is testable
// with a fake clock and transports; the real wiring is in src/online/app.ts.

import { DEFAULT_DIFFICULTY } from '../game/config';
import type { Difficulty, Intent, MatchState, Team } from '../game/types';
import { seatToken, randomRoomCode, inviteLink, parseJoinInput, ROOM_CODE_ERROR } from '../net/room-code';
import type { MatchSim } from '../net/match-sim';
import type { DevParams } from '../net/protocol';
import type { LockstepSim } from '../net/sim';
import type { Transport } from '../net/transport';
import { RollbackClient } from '../net/rollback-client';
import type { LobbyInput } from '../ui/lobby';
import { matchStatRows } from '../ui/screens';
import { screenToSimIntent } from './mirror';
import type { ConnectionQuality, OnlineActions, OnlineProblem, OnlineView } from './types';

export const RECONNECT_WINDOW_MS = 30_000;
const RECONNECT_EVERY_MS = 2000;
const SILENT_FILL_MS = 1500;

export type Probe = (httpUrl: string) => Promise<number | null>;

export interface OnlineDeps {
  /** Monotonic page clock in ms. */
  now(): number;
  /** e.g. ws://127.0.0.1:8787 (VITE_RELAY_URL). */
  relayUrl: string;
  makeTransport(url: string): Transport;
  /** Plain GET status of a URL (null = network failure); used to tell a rejected room from an unreachable relay. */
  probe: Probe;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  /** App base URL for invite links (e.g. https://host/game/). */
  inviteBase: string;
  random(): number;
  simVersion: string;
  createSim(params: Parameters<ConstructorParameters<typeof RollbackClient>[0]['createSim']>[0]): LockstepSim;
  /** Raw (screen-space) local intent; consumed once per sampled tick. */
  sampleInput(): Intent;
  /** Game keys are captured only while true (from match start; false in the lobby so Enter/Space reach the UI). */
  setPlaying(active: boolean): void;
  hasFocus(): boolean;
  /** Leave Play Online and go back to the landing screen. */
  exit(): void;
  /** DEV MODE builds only: the host's active 'match'-scope dev settings (absent in production builds). */
  devParams?(): DevParams | undefined;
}

type Stage =
  | { kind: 'menu' }
  | { kind: 'join'; code: string; error: string | null }
  | { kind: 'online'; room: string; role: 'host' | 'guest' }
  | { kind: 'problem'; problem: OnlineProblem; retry?: { room: string; role: 'host' | 'guest' } };

const qualityOf = (rtt: number | null): ConnectionQuality => (rtt === null ? 'unknown' : rtt < 80 ? 'good' : rtt < 160 ? 'fair' : 'poor');

export class OnlineSession {
  private stage: Stage = { kind: 'menu' };
  client: RollbackClient | null = null;
  private room = '';
  private role: 'host' | 'guest' = 'host';
  private ai: Difficulty | undefined;
  private lostAt: number | null = null;
  private lastReconnectAt = -1e9;
  private probing = false;
  private probed: OnlineProblem | null = null;
  private joinBusy = false;
  /** The last code we tried to join and could not (kept in the field when the player goes back to fix it). */
  private lastJoinCode: string | null = null;
  private hadMatch = false;
  private destroyed = false;

  constructor(private d: OnlineDeps) {}

  /** What the screens should show right now. */
  view(): OnlineView {
    const st = this.stage;
    if (st.kind === 'menu') return { kind: 'menu', chromiumNotice: true };
    if (st.kind === 'join') return { kind: 'join', code: st.code, error: st.error, busy: this.joinBusy };
    if (st.kind === 'problem') return { kind: 'problem', problem: st.problem };
    return this.onlineView();
  }

  readonly actions: OnlineActions = {
    // No level given (e.g. "Host your own room" from a refusal): the shared default, sent explicitly so the lobby shows it.
    host: (aiLevel) => this.connect(randomRoomCode(this.d.random), 'host', aiLevel ?? DEFAULT_DIFFICULTY),
    openJoin: () => {
      // From a refusal ("Try another code"): drop the dead connection, keep what they typed, and re-enable Join.
      this.teardownClient();
      this.joinBusy = false;
      this.stage = { kind: 'join', code: this.lastJoinCode ?? '', error: null };
    },
    menu: () => {
      this.teardownClient();
      this.joinBusy = false;
      this.stage = { kind: 'menu' };
    },
    join: (raw) => this.join(raw),
    back: () => {
      if (this.stage.kind === 'join') this.stage = { kind: 'menu' };
      else this.leave();
    },
    retry: () => {
      const r = this.stage.kind === 'problem' ? this.stage.retry : this.stage.kind === 'online' ? { room: this.room, role: this.role } : undefined;
      if (r) this.connect(r.room, r.role, this.ai);
      else this.stage = { kind: 'menu' };
    },
    ready: (next) => this.client?.setReady(next),
    rematch: () => this.client?.requestRematch(),
    leave: () => this.leave(),
  };

  /** Landing 'Play Online' (and ?join=CODE): open the menu, or jump straight into a join. */
  open(joinCode?: string): void {
    this.stage = { kind: 'menu' };
    if (joinCode !== undefined) this.join(joinCode);
  }

  private join(raw: string): void {
    const p = parseJoinInput(raw);
    if (!p.valid) {
      this.stage = { kind: 'join', code: p.code, error: p.error ?? ROOM_CODE_ERROR };
      return;
    }
    this.lastJoinCode = p.code;
    this.connect(p.code, 'guest');
  }

  private connect(room: string, role: 'host' | 'guest', ai?: Difficulty): void {
    this.teardownClient();
    this.room = room;
    this.role = role;
    this.ai = ai;
    this.lostAt = null;
    this.hadMatch = false;
    this.probed = null;
    this.probing = false;
    this.joinBusy = true;
    const key = `arena-online-token-${room}-${role}`;
    const token = seatToken(this.d.storage.getItem(key));
    this.d.storage.setItem(key, token);
    this.stage = { kind: 'online', room, role };
    this.client = new RollbackClient({
      transport: this.d.makeTransport(`${this.d.relayUrl}/ws/${room}`),
      now: this.d.now,
      room,
      token,
      simVersion: this.d.simVersion,
      createSim: (p) => this.d.createSim(p),
      sample: () => screenToSimIntent(this.client?.side ?? null, this.d.sampleInput()),
      role,
      ...(role === 'host' && ai ? { ai } : {}),
      ...(role === 'host' && this.d.devParams?.() ? { dev: this.d.devParams()! } : {}),
      onEvent: (e) => {
        if (e.type === 'start') {
          this.lostAt = null;
          this.hadMatch = true;
          this.d.setPlaying(true);
        } else if (e.type === 'joined') {
          this.joinBusy = false;
          this.lastJoinCode = null;
          if (!this.hadMatch) this.lostAt = null; // mid-match the reconnect completes at the resumed `start`
        } else if (e.type === 'end') this.d.setPlaying(false);
      },
    });
  }

  private teardownClient(): void {
    this.client?.leave();
    this.client = null;
    this.d.setPlaying(false);
  }

  private leave(): void {
    this.teardownClient();
    this.stage = { kind: 'menu' };
    this.d.exit();
  }

  /** Housekeeping at any rate (handshake retries, heartbeat, reconnection). Call from the worker ticker too. */
  pump(): void {
    const c = this.client;
    if (!c || this.destroyed) return;
    c.pump();
    const now = this.d.now();
    // The relay told us why it closed the room (busy / lobby timeout): that is final, do not reconnect into a fresh room.
    const refused = c.lastError?.code === 'busy' || c.lastError?.code === 'timeout';
    if (c.closed && c.state === 'finished' && !c.lastError) {
      // The socket dropped on the result screen: reconnect to it (the score stays up, a rematch is still possible).
      // The relay's result-linger timeout bounds this; a refusal (the room closed) sets lastError and stops it.
      if (now - this.lastReconnectAt >= RECONNECT_EVERY_MS) {
        this.lastReconnectAt = now;
        c.rejoinResult(this.d.makeTransport(`${this.d.relayUrl}/ws/${this.room}`));
      }
    } else if (c.closed && !refused && c.state !== 'ended' && c.state !== 'finished') {
      if (c.side === null && c.rb === null) {
        // Never joined: find out whether the relay is down or the room code was refused.
        if (!this.probing && !this.probed) void this.probeFailure();
      } else {
        this.lostAt ??= now;
        if (now - this.lostAt >= RECONNECT_WINDOW_MS) {
          this.stage = { kind: 'problem', problem: { kind: 'forfeit-loss' } };
          this.teardownClient();
        } else if (now - this.lastReconnectAt >= RECONNECT_EVERY_MS) {
          this.lastReconnectAt = now;
          c.rebind(this.d.makeTransport(`${this.d.relayUrl}/ws/${this.room}`));
        }
      }
    }
  }

  private async probeFailure(): Promise<void> {
    this.probing = true;
    const status = await this.d.probe(`${this.d.relayUrl.replace(/^ws/, 'http')}/ws/${this.room}`);
    this.probing = false;
    if (this.destroyed || !this.client?.closed || this.client.side !== null) return;
    // 404 = code refused; 503/429 = the relay is up but full or limiting us (free-tier cap, rate limits).
    this.probed = status === 404 ? { kind: 'bad-code', code: this.room } : status === 429 ? { kind: 'rate-limited' } : status === 503 ? { kind: 'busy' } : { kind: 'unreachable' };
  }

  /** One fixed 60 Hz tick slot (the app drives this from a worker timer, not requestAnimationFrame). */
  step(): void {
    this.client?.step();
  }

  get sim(): MatchSim | null {
    return (this.client?.sim as MatchSim | null) ?? null;
  }
  get localSide(): Team | null {
    return this.client?.side ?? null;
  }

  private problemFor(c: RollbackClient): OnlineProblem | null {
    const terminal = c.lastError?.code === 'busy' || c.lastError?.code === 'timeout';
    if (c.lastError && (!c.rb || terminal)) {
      const { code, reason } = c.lastError;
      if (reason === 'not-found') return { kind: 'room-not-found', code: this.room };
      if (reason === 'ended') return { kind: 'match-ended' };
      if (reason === 'in-match') return { kind: 'in-match' };
      return code === 'version' ? { kind: 'version' } : code === 'room' ? { kind: 'bad-code', code: this.room } : code === 'busy' ? { kind: 'busy' } : code === 'timeout' ? { kind: 'room-timeout' } : { kind: 'room-full' };
    }
    if (c.endInfo && c.endInfo.reason !== 'finished') {
      if (c.endInfo.reason === 'abort') return { kind: 'aborted' };
      return c.endInfo.winner === c.side ? { kind: 'forfeit-win' } : { kind: 'forfeit-loss' };
    }
    if (this.lostAt !== null && c.state !== 'finished' && c.state !== 'ended' && (c.closed || c.state === 'connecting')) {
      return { kind: 'reconnecting', secondsLeft: Math.max(0, Math.ceil((RECONNECT_WINDOW_MS - (this.d.now() - this.lostAt)) / 1000)) };
    }
    if (c.closed && c.state !== 'finished' && c.state !== 'ended') {
      if (this.lostAt !== null) return { kind: 'reconnecting', secondsLeft: Math.max(0, Math.ceil((RECONNECT_WINDOW_MS - (this.d.now() - this.lostAt)) / 1000)) };
      if (this.probed) return this.probed;
      return null; // still finding out
    }
    return null;
  }

  private onlineView(): OnlineView {
    const c = this.client;
    if (!c) return { kind: 'hidden' };
    const problem = this.problemFor(c);
    if (problem) return { kind: 'problem', problem };
    if (c.state === 'playing') {
      const side = c.side ?? 'home';
      const peer: Team = side === 'home' ? 'away' : 'home';
      if (!c.peerPresent && this.peerGoneAt !== null) {
        const secondsLeft = Math.max(0, Math.ceil((RECONNECT_WINDOW_MS - (this.d.now() - this.peerGoneAt)) / 1000));
        return { kind: 'problem', problem: { kind: 'peer-gone', secondsLeft } };
      }
      const rtt = c.rttMs;
      return {
        kind: 'match',
        hud: {
          room: this.room,
          side,
          rttMs: rtt === null ? null : Math.round(rtt),
          quality: qualityOf(rtt),
          opponent: !c.peerPresent ? 'gone' : this.d.now() - c.lastFillAt[peer] < SILENT_FILL_MS ? 'silent' : 'ok',
          hasFocus: this.d.hasFocus(),
        },
      };
    }
    if (c.state === 'finished' || c.state === 'ended') {
      const sim = this.sim;
      const side = c.side ?? 'home';
      const peer: Team = side === 'home' ? 'away' : 'home';
      if (!sim) return { kind: 'hidden' };
      const st = sim.state as MatchState;
      return {
        kind: 'result',
        result: {
          side,
          score: { home: st.score.home, away: st.score.away },
          rows: matchStatRows(st),
          rematch: c.rematchWant[side] ? 'waiting' : c.rematchWant[peer] ? 'opponent-ready' : 'idle',
          opponentLeft: !c.peerPresent,
          connection: c.state === 'finished' && c.lastError ? 'closed' : c.state === 'finished' && (c.closed || c.rejoining) ? 'reconnecting' : 'ok',
          forfeit: c.endInfo?.reason === 'forfeit',
        },
      };
    }
    // connecting / lobby
    const input: LobbyInput = {
      state: c.state,
      side: c.side,
      room: this.room,
      link: inviteLink(this.d.inviteBase, this.room),
      lobby: c.lobby,
      lobbyAt: c.lobbyAt,
      ...(c.lobby?.ai ? { ai: c.lobby.ai } : {}),
      ...(c.sidesSwapped ? { rematch: true } : {}),
      role: this.role,
      now: this.d.now(),
      error: null,
    };
    return { kind: 'lobby', input, role: this.role };
  }

  /** When the opponent's socket dropped mid-match (for the 30 s countdown). Updated by `observe`. */
  private peerGoneAt: number | null = null;

  /** Call each frame before view(): tracks peer presence transitions. */
  observe(): void {
    const c = this.client;
    if (!c) return;
    if (c.state === 'playing' && !c.peerPresent) this.peerGoneAt ??= this.d.now();
    else this.peerGoneAt = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.teardownClient();
  }
}
