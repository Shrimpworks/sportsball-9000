// Gate (pure core): the global, free-tier-protecting bookkeeping behind the relay.
//   - matches started per UTC day vs MATCH_CAP_PER_DAY  -> new rooms / starts refused ("busy")
//   - live rooms (global and per IP), room creations per hour per IP, concurrent connections per IP
//   - repeated invalid room codes per IP
// State is one small JSON-serialisable object so the Durable Object can persist it between requests
// (a Gate with no open sockets is evicted from memory). Everything here is deterministic given the clock.

import type { Limits } from './config';

export type GateState = {
  day: string; // UTC day 'YYYY-MM-DD' the counter belongs to
  matchesToday: number;
  rooms: Record<string, { ip: string; created: number; expires: number }>;
  conns: Record<string, { ip: string; room: string; expires: number }>;
  creates: Record<string, number[]>; // ip -> room creation timestamps (last hour)
  badCodes: Record<string, number[]>; // ip -> invalid-code timestamps (window)
};

export const freshGateState = (): GateState => ({ day: '', matchesToday: 0, rooms: {}, conns: {}, creates: {}, badCodes: {} });

export type AdmitRefusal = 'busy' | 'rooms' | 'ip-rooms' | 'ip-rate' | 'ip-connections' | 'room-connections' | 'banned';
export type AdmitResult = { ok: true; created: boolean; matchesToday: number; busy: boolean } | { ok: false; reason: AdmitRefusal; status: 429 | 503 };

const HISTORY_ADDRESSES = 512;
const ROOM_CONNECTIONS = 6;
const HOUR = 3_600_000;
/** A lease that was never released (crashed room) heals itself after this long. */
export const LEASE_MS = 25 * 60_000;

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class GateCore {
  constructor(
    public state: GateState,
    private limits: Limits,
    private now: () => number,
  ) {}

  private prune(): void {
    const t = this.now();
    const day = utcDay(t);
    if (this.state.day !== day) {
      this.state.day = day;
      this.state.matchesToday = 0;
    }
    for (const [k, v] of Object.entries(this.state.rooms)) if (v.expires <= t) delete this.state.rooms[k];
    for (const [k, v] of Object.entries(this.state.conns)) if (v.expires <= t) delete this.state.conns[k];
    for (const [k, v] of Object.entries(this.state.creates)) {
      const keep = v.filter((x) => t - x < HOUR);
      if (keep.length) this.state.creates[k] = keep;
      else delete this.state.creates[k];
    }
    for (const [k, v] of Object.entries(this.state.badCodes)) {
      const keep = v.filter((x) => t - x < this.limits.badCodeWindowMs);
      if (keep.length) this.state.badCodes[k] = keep;
      else delete this.state.badCodes[k];
    }
  }

  private isBanned(ip: string): boolean {
    return (this.state.badCodes[ip]?.length ?? 0) >= this.limits.badCodeLimit;
  }

  get busy(): boolean {
    this.prune();
    return this.state.matchesToday >= this.limits.matchCapPerDay;
  }

  /** A client sent a syntactically invalid room code. Returns true while this address is still allowed. */
  badCode(ip: string): boolean {
    this.prune();
    // Keep a sliding window of the latest strikes. A blocked source cannot grow the persisted array.
    if (!this.state.badCodes[ip] && Object.keys(this.state.badCodes).length >= HISTORY_ADDRESSES) return false;
    const strikes = this.state.badCodes[ip] ??= [];
    strikes.push(this.now());
    if (strikes.length > this.limits.badCodeLimit) strikes.splice(0, strikes.length - this.limits.badCodeLimit);
    return !this.isBanned(ip);
  }

  /**
   * Decide whether a WebSocket for `room` from `ip` may be opened. An unknown room is a creation: it needs
   * capacity (rooms, per-IP rooms and creation rate) and must not hit the daily match cap. Joining a live room
   * only needs a free connection slot. On success the connection lease `connId` is recorded.
   */
  admit(ip: string, room: string, connId: string): AdmitResult {
    const result = this.peek(ip, room);
    if (result !== 'ok') return { ok: false, reason: result, status: result === 'busy' || result === 'rooms' ? 503 : 429 };
    const t = this.now();
    const existing = this.state.rooms[room];
    let created = false;
    if (!existing) {
      this.state.rooms[room] = { ip, created: t, expires: t + LEASE_MS };
      (this.state.creates[ip] ??= []).push(t);
      created = true;
    } else {
      existing.expires = t + LEASE_MS;
    }
    this.state.conns[connId] = { ip, room, expires: t + LEASE_MS };
    return { ok: true, created, matchesToday: this.state.matchesToday, busy: this.state.matchesToday >= this.limits.matchCapPerDay };
  }

  /** Read-only admission check for the diagnostics probe (GET /ws/<room>): never records anything. */
  peek(ip: string, room: string): 'ok' | AdmitRefusal {
    this.prune();
    if (this.isBanned(ip)) return 'banned';
    const leases = Object.values(this.state.conns);
    if (leases.filter(c => c.ip === ip).length >= this.limits.maxConnectionsPerIp) return 'ip-connections';
    // Leave space for the two seats and their overlapping handshakes.
    if (leases.filter(c => c.room === room).length >= ROOM_CONNECTIONS) return 'room-connections';
    if (this.state.rooms[room]) return 'ok';
    if (this.state.matchesToday >= this.limits.matchCapPerDay) return 'busy';
    if (Object.keys(this.state.rooms).length >= this.limits.maxRooms) return 'rooms';
    if (Object.values(this.state.rooms).filter(r => r.ip === ip).length >= this.limits.maxLiveRoomsPerIp) return 'ip-rooms';
    if ((this.state.creates[ip]?.length ?? 0) >= this.limits.maxRoomCreatesPerHourPerIp) return 'ip-rate';
    if (!this.state.creates[ip] && Object.keys(this.state.creates).length >= HISTORY_ADDRESSES) return 'busy';
    return 'ok';
  }

  release(connId: string): void {
    const lease = this.state.conns[connId];
    if (!lease) return;
    delete this.state.conns[connId];
    if (!Object.values(this.state.conns).some(c => c.room === lease.room)) delete this.state.rooms[lease.room];
  }

  /** A match started (counted once per start, including rematches). */
  matchStarted(): { matchesToday: number; busy: boolean } {
    this.prune();
    this.state.matchesToday += 1;
    return { matchesToday: this.state.matchesToday, busy: this.state.matchesToday >= this.limits.matchCapPerDay };
  }

  stats(): { matchesToday: number; cap: number; busy: boolean; rooms: number; connections: number } {
    this.prune();
    return {
      matchesToday: this.state.matchesToday,
      cap: this.limits.matchCapPerDay,
      busy: this.state.matchesToday >= this.limits.matchCapPerDay,
      rooms: Object.keys(this.state.rooms).length,
      connections: Object.keys(this.state.conns).length,
    };
  }
}
