// Relay configuration: environment bindings, tunable limits (each an env var with a safe default),
// the WebSocket Origin rule and a few tiny helpers. Pure functions so they are unit-testable in Node.
import { LOBBY_TIMEOUT_MS } from '../../src/net/room-code';

export interface Env {
  ROOM: DurableObjectNamespace;
  GATE: DurableObjectNamespace;
  /** Workers Static Assets binding (the built site). Absent in tests. */
  ASSETS?: Fetcher;
  /** 'development' (wrangler dev), 'staging' or 'production'. Unknown values are treated as production. */
  ENVIRONMENT?: string;
  /** Extra comma-separated exact origins allowed besides https://<Host> (e.g. a custom domain). */
  ALLOWED_ORIGIN?: string;
  /** '1' permits loopback diagnostics or authenticated staging access. */
  DEBUG_ENDPOINT?: string;
  /** Staging only, provisioned as a Worker secret. Never embedded in the client. */
  DEBUG_TOKEN?: string;
  BUILD_SHA?: string;
  MATCH_CAP_PER_DAY?: string;
  MAX_MESSAGE_BYTES?: string;
  MAX_SNAPSHOT_BYTES?: string;
  MAX_MSGS_PER_SEC?: string;
  MAX_CONNECTIONS_PER_IP?: string;
  MAX_LIVE_ROOMS_PER_IP?: string;
  MAX_ROOM_CREATES_PER_HOUR_PER_IP?: string;
  MAX_ROOMS?: string;
  LOBBY_TIMEOUT_MS?: string;
  MAX_MATCH_MS?: string;
  RESULT_LINGER_MS?: string;
  BAD_CODE_LIMIT?: string;
  BAD_CODE_WINDOW_MS?: string;
}

export type Limits = {
  /** Matches started per UTC day before new starts are refused (free-tier protection). */
  matchCapPerDay: number;
  /** Largest ordinary client message (hello, in, hash, ready, ...). Input frames are about 150 bytes. */
  maxMessageBytes: number;
  /** Largest `snapshot` message (the host's state after a desync); ordinary messages never come close. */
  maxSnapshotBytes: number;
  /** Sustained messages per second per connection (a healthy client sends about 65). */
  maxMsgsPerSec: number;
  maxConnectionsPerIp: number;
  maxLiveRoomsPerIp: number;
  maxRoomCreatesPerHourPerIp: number;
  /** Live rooms across the whole Worker. */
  maxRooms: number;
  /** A room that has not started a match this long after it entered the lobby is closed. */
  lobbyTimeoutMs: number;
  /** A match running longer than this is ended. */
  maxMatchMs: number;
  /** A finished or ended room (result screen) is closed this long after the match, so idle tabs cannot hold it open. */
  resultLingerMs: number;
  /** At most one large (snapshot-sized) message per connection per this many ms. */
  largeMessageIntervalMs: number;
  /** Invalid room codes from one address within the window before that address is refused. */
  badCodeLimit: number;
  badCodeWindowMs: number;
};

const num = (v: string | undefined, def: number, min: number, max: number): number => {
  if (v === undefined || v.trim() === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def;
};

export const DEFAULT_LIMITS: Limits = {
  matchCapPerDay: 150,
  maxMessageBytes: 4096,
  maxSnapshotBytes: 1_500_000,
  maxMsgsPerSec: 90,
  maxConnectionsPerIp: 6,
  maxLiveRoomsPerIp: 3,
  maxRoomCreatesPerHourPerIp: 10,
  maxRooms: 60,
  lobbyTimeoutMs: LOBBY_TIMEOUT_MS, // shared with the client, which tells the host how long the room stays open
  maxMatchMs: 600_000,
  resultLingerMs: 300_000,
  largeMessageIntervalMs: 5000,
  badCodeLimit: 8,
  badCodeWindowMs: 600_000,
};

export function parseLimits(env: Partial<Env>): Limits {
  const d = DEFAULT_LIMITS;
  const maxSnapshotBytes = num(env.MAX_SNAPSHOT_BYTES, d.maxSnapshotBytes, 1024, 8_000_000);
  return {
    matchCapPerDay: num(env.MATCH_CAP_PER_DAY, d.matchCapPerDay, 0, 1_000_000),
    // Never let the ordinary-frame path bypass a tighter snapshot ceiling.
    maxMessageBytes: Math.min(maxSnapshotBytes, num(env.MAX_MESSAGE_BYTES, d.maxMessageBytes, 256, 1_000_000)),
    maxSnapshotBytes,
    maxMsgsPerSec: num(env.MAX_MSGS_PER_SEC, d.maxMsgsPerSec, 5, 10_000),
    maxConnectionsPerIp: num(env.MAX_CONNECTIONS_PER_IP, d.maxConnectionsPerIp, 1, 1000),
    maxLiveRoomsPerIp: num(env.MAX_LIVE_ROOMS_PER_IP, d.maxLiveRoomsPerIp, 1, 1000),
    maxRoomCreatesPerHourPerIp: num(env.MAX_ROOM_CREATES_PER_HOUR_PER_IP, d.maxRoomCreatesPerHourPerIp, 1, 10_000),
    maxRooms: num(env.MAX_ROOMS, d.maxRooms, 1, 100_000),
    lobbyTimeoutMs: num(env.LOBBY_TIMEOUT_MS, d.lobbyTimeoutMs, 1000, 86_400_000),
    maxMatchMs: num(env.MAX_MATCH_MS, d.maxMatchMs, 10_000, 86_400_000),
    resultLingerMs: num(env.RESULT_LINGER_MS, d.resultLingerMs, 1000, 86_400_000),
    largeMessageIntervalMs: d.largeMessageIntervalMs,
    badCodeLimit: num(env.BAD_CODE_LIMIT, d.badCodeLimit, 1, 10_000),
    badCodeWindowMs: num(env.BAD_CODE_WINDOW_MS, d.badCodeWindowMs, 1000, 86_400_000),
  };
}

export const environmentOf = (env: Partial<Env>): 'development' | 'staging' | 'production' =>
  env.ENVIRONMENT === 'development' || env.ENVIRONMENT === 'staging' ? env.ENVIRONMENT : 'production';

/**
 * WebSocket Origin rule. Browsers always send Origin, so this stops OTHER websites from using our relay
 * (a non-browser client can fake it; the per-IP limits cover that).
 * - production / staging: the Origin must be exactly https://<Host> (or one of ALLOWED_ORIGIN);
 * - development on loopback only: http://localhost[:port] and http://127.0.0.1[:port] too, and a missing Origin
 *   (Node smoke scripts).
 */
const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

export function originAllowed(origin: string | null, host: string, env: Partial<Env>): boolean {
  const local = environmentOf(env) === 'development' && loopback.test(host);
  if (origin === null) return local;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin) return false;
  if (local && loopback.test(url.host) && (url.protocol === 'http:' || url.protocol === 'https:')) return true;
  return url.protocol === 'https:' && (url.host === host ||
    (env.ALLOWED_ORIGIN ?? '').split(',').some(value => value.trim() === origin));
}

export function debugAllowed(request: Request, env: Partial<Env>): boolean {
  const url = new URL(request.url);
  if (env.DEBUG_ENDPOINT !== '1' || request.method !== 'GET' || url.search) return false;
  const origin = request.headers.get('Origin');
  if (origin !== null && !originAllowed(origin, url.host, env)) return false;
  if (environmentOf(env) === 'development') return loopback.test(url.host);
  const key = env.DEBUG_TOKEN;
  return environmentOf(env) === 'staging' && url.protocol === 'https:' &&
    !!key && /^[A-Za-z0-9_-]{32,128}$/.test(key) && request.headers.get('Authorization') === `Bearer ${key}`;
}

/** CORS for plain (non-WebSocket) answers: only echo an allowed origin, never a wildcard. */
export function corsHeaders(origin: string | null, host: string, env: Partial<Env>): Record<string, string> {
  return origin && originAllowed(origin, host, env) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : { vary: 'Origin' };
}

/** Short stable hash of the client address (never stored or logged in clear). */
export async function hashIp(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`arena-relay:${ip}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
