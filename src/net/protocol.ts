// Multiplayer wire protocol (lead). Pure: no DOM, clocks or randomness.
//
// Topology: every client runs the deterministic sim. The relay is an input SEQUENCER: it
// confirms tick T once it holds both players' inputs for T, or fills a missing one with
// NEUTRAL after the tick's deadline (AFK / blurred / disconnected players get no autopilot).
// Clients step only confirmed ticks, so a fill can never diverge between clients.

import { DIFFICULTIES } from '../game/config';
import type { AiStyle, Difficulty, Intent, Team, Vec } from '../game/types';

export const PROTOCOL_VERSION = 1;
export const TICK_MS = 1000 / 60;

/** Hash checkpoints every this many ticks. */
export const HASH_INTERVAL = 60;

// ---- Input codes: one byte per player per tick ------------------------------------------
// bits 0-3 direction (0 none, 1 up, 2 up-right, 3 right, 4 down-right, 5 down, 6 down-left,
// 7 left, 8 up-left), bits 4-5 action (0 none, 1 switch, 2 shootOrCheck, 3 pass), bit 6 sprint.
// BOTH players' inputs, including a player's own, go through decodeIntent, so a diagonal is the
// exact same Math.SQRT1_2 constant on every machine (input.ts uses Math.hypot, which can differ).

export const NEUTRAL_CODE = 0;
const S = Math.SQRT1_2;
const MOVES: readonly Vec[] = [
  { x: 0, y: 0 },
  { x: 0, y: -1 },
  { x: S, y: -S },
  { x: 1, y: 0 },
  { x: S, y: S },
  { x: 0, y: 1 },
  { x: -S, y: S },
  { x: -1, y: 0 },
  { x: -S, y: -S },
];
const ACTIONS = [undefined, 'switch', 'shootOrCheck', 'pass'] as const;

/** Direction index 0..8 from a move vector (sign with a 0.3 dead zone). */
export function dirIndex(move: Vec): number {
  const sx = move.x > 0.3 ? 1 : move.x < -0.3 ? -1 : 0;
  const sy = move.y > 0.3 ? 1 : move.y < -0.3 ? -1 : 0;
  const table: Record<string, number> = {
    '0,0': 0, '0,-1': 1, '1,-1': 2, '1,0': 3, '1,1': 4, '0,1': 5, '-1,1': 6, '-1,0': 7, '-1,-1': 8,
  };
  return table[`${sx},${sy}`]!;
}

export function encodeIntent(intent: Intent): number {
  const action = intent.action ? ACTIONS.indexOf(intent.action) : 0;
  return dirIndex(intent.move) | (action << 4) | (intent.sprint ? 64 : 0);
}

/** Canonical intent for a code. Fresh objects each call (the sim may not retain them). */
export function decodeIntent(code: number): Intent {
  const m = MOVES[code & 15] ?? MOVES[0]!;
  const out: Intent = { move: { x: m.x, y: m.y } };
  const action = ACTIONS[(code >> 4) & 3];
  if (action) out.action = action;
  if (code & 64) out.sprint = true;
  return out;
}

/** Canonical form of an intent as the sim will see it on every client. */
export const canonicalIntent = (intent: Intent): Intent => decodeIntent(encodeIntent(intent));

/** Packed 6-byte frame: tick u32 LE, code u8, flags u8 (bit0 = filled by the relay). */
export function packFrame(tick: number, code: number, filled = false): Uint8Array {
  const b = new Uint8Array(6);
  new DataView(b.buffer).setUint32(0, tick >>> 0, true);
  b[4] = code & 127;
  b[5] = filled ? 1 : 0;
  return b;
}
export function unpackFrame(b: Uint8Array): { tick: number; code: number; filled: boolean } {
  return { tick: new DataView(b.buffer, b.byteOffset, 6).getUint32(0, true), code: b[4]! & 127, filled: (b[5]! & 1) === 1 };
}

// ---- Messages ---------------------------------------------------------------------------

/** A confirmed tick: [homeCode, awayCode, fillBits] with fillBits 1 = home filled, 2 = away filled. */
export type ConfTick = readonly [number, number, number];

/**
 * DEV MODE ('match'-scope settings, docs/dev-mode.md): small string key/value pairs that change the simulation, chosen
 * by the host on a staging or dev build. Only a staging/development relay accepts them (production strips them), and
 * they are absent from every normal match, so the wire format and bytes of a normal match are unchanged.
 */
export type DevParams = Record<string, string>;
const DEV_KEY = /^[a-z][A-Za-z0-9]{0,31}$/;
const DEV_VALUE = /^[A-Za-z0-9_-]{1,32}$/;
export const isDevParams = (x: unknown): x is DevParams =>
  typeof x === 'object' && x !== null && !Array.isArray(x) && Object.keys(x).length <= 8 &&
  Object.entries(x).every(([k, v]) => DEV_KEY.test(k) && typeof v === 'string' && DEV_VALUE.test(v));

export type MatchParams = {
  seed: number;
  preset: string;
  difficulty: Record<Team, Difficulty>;
  /** AI style per side. Omitted when both are standard, so the default wire format is unchanged. */
  aiStyle?: Record<Team, AiStyle>;
  inputDelay: number;
  /** DEV MODE only (staging/dev relay): 'match'-scope dev settings both clients simulate with. Absent normally. */
  dev?: DevParams;
};

/** `aiStyle` is optional on the wire (absent = both standard); when present it must name a known style per side. */
function validAiStyle(v: unknown): boolean {
  if (v === undefined) return true;
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  const ok = (x: unknown): boolean => x === 'standard' || x === 'attacking';
  return ok(o.home) && ok(o.away);
}

export type ClientMessage =
  /** `role` makes the seat explicit: host = home, guest = away (omitted: first joiner is home). */
  | {
      v: number;
      t: 'hello';
      simVersion: string;
      room: string;
      token: string;
      role?: 'host' | 'guest';
      /** Host only: AI level of the other 8 athletes (room setting; ignored from a guest). */
      ai?: Difficulty;
      /**
       * 'result': the socket dropped while this client sat on the result screen, and it is reconnecting to THAT
       * screen (keep the finished match and the rematch handshake). Refused with `error room` if the room no
       * longer holds that finished match. Omitted: a normal join (a known token in a finished room = the player
       * came back to play again, so the room returns to the ready-up lobby).
       */
      rejoin?: 'result';
      /** Host only, DEV MODE builds: 'match'-scope dev settings. A production relay ignores them. */
      dev?: DevParams;
    }
  /** Ready-up toggle (`ready` omitted = true, the legacy meaning). Only honoured in the lobby, and not once the kickoff countdown runs. */
  | { v: number; t: 'ready'; ready?: boolean }
  /** Input frames [tick, code], redundant (last few ticks) to survive loss; `ack` = confirmed ticks held. */
  | { v: number; t: 'in'; frames: [number, number][]; ack: number; tick?: number; adv?: number }
  /** `e` = resync epoch the sender believes it is in; stale epochs are ignored by the relay. */
  | { v: number; t: 'hash'; tick: number; h: string; e: number }
  | { v: number; t: 'snapshot'; tick: number; state: string }
  | { v: number; t: 'result'; tick: number; h: string }
  /** Rematch request after a finished match (idempotent; both seats must send it). */
  | { v: number; t: 'rematch' }
  /** Heartbeat + RTT probe: the relay echoes `ts` back as `pong`. */
  | { v: number; t: 'ping'; ts: number }
  | { v: number; t: 'leave' };

/** Lobby (waiting room) snapshot. Idempotent: the newest `n` wins, so unordered or lossy delivery is fine. */
export type LobbyPhase = 'waiting' | 'readyup' | 'countdown';
export type LobbySeat = { present: boolean; ready: boolean };
export type LobbyMessage = {
  v: number;
  t: 'lobby';
  /** Monotonic snapshot counter; ignore a snapshot with n <= the newest seen. */
  n: number;
  /** waiting = one seat filled; readyup = both present; countdown = both ready, kickoff 3-2-1 running. */
  phase: LobbyPhase;
  seats: Record<Team, LobbySeat>;
  /** Relative ms until the match auto-starts no matter what (0 while waiting). Receiver-clock independent. */
  remainingMs: number;
  /** countdown only: relative ms until kickoff (<= remainingMs). */
  startsInMs?: number;
  /** The RECIPIENT's seat (sides swap on a rematch, so the lobby is where a client learns its new side). */
  you?: Team;
  /** Room setting chosen by the host: AI level of the 8 non-human athletes (shown in the lobby). */
  ai?: Difficulty;
  /** DEV MODE: the 'match'-scope dev settings this room will start with (staging/dev relays only). */
  dev?: DevParams;
};

export type ServerMessage =
  | LobbyMessage
  /**
   * Who has asked for a rematch (idempotent snapshot). When both have, the room returns to the lobby with the
   * sides swapped and goes STRAIGHT into the kickoff countdown (`lobby` phase 'countdown', both seats ready).
   */
  | { v: number; t: 'rematch'; want: Record<Team, boolean> }
  | { v: number; t: 'pong'; ts: number }
  | { v: number; t: 'joined'; side: Team; token: string; peer: boolean }
  /** `side` repeats the seat so a reordered `start` never leaves a client guessing. */
  | { v: number; t: 'start'; params: MatchParams; resume: boolean; side?: Team }
  | { v: number; t: 'conf'; from: number; ticks: ConfTick[] }
  /** Rollback mode: the relay forwards a peer's input frames (`tick` = sender's tick, `adv` = its frame-lead estimate). */
  | { v: number; t: 'in'; side: Team; frames: [number, number][]; ack: number; tick?: number; adv?: number; echo?: number }
  /** Rollback mode: authoritative neutral input for `side` over ticks [from, to] (late or absent player). */
  | { v: number; t: 'fill'; side: Team; from: number; to: number; echo?: number }
  | { v: number; t: 'desync'; tick: number; n: number }
  | { v: number; t: 'snapshot'; tick: number; state: string }
  | { v: number; t: 'peer'; state: 'gone' | 'back'; side: Team }
  | { v: number; t: 'end'; reason: 'forfeit' | 'abort' | 'finished'; winner: Team | null }
  /** `reason` (optional, newer relays) says WHY a join was refused, so the player gets a specific message. */
  | { v: number; t: 'error'; code: 'version' | 'full' | 'room' | 'protocol' | 'busy' | 'timeout'; message: string; reason?: JoinRefusal };

/**
 * Why a join was refused (on `error`, next to the code it always had):
 * - `full`: 'two-players' (both seats taken: a lobby, or both players on the result screen) or 'in-match' (a match runs).
 * - `room`: 'not-found' (a guest joined a code nobody hosts: a typo or a closed room) or 'ended' (that match is over).
 * Older clients ignore it and show the generic message for the code.
 */
export type JoinRefusal = 'two-players' | 'in-match' | 'not-found' | 'ended';
export const JOIN_REFUSALS: readonly JoinRefusal[] = ['two-players', 'in-match', 'not-found', 'ended'];

export type Message = ClientMessage | ServerMessage;

type DistOmit<T, K extends keyof Message> = T extends unknown ? Omit<T, K> : never;

/** Serialize a message, adding the protocol version. */
export const send = (m: DistOmit<Message, 'v'>): string => JSON.stringify({ v: PROTOCOL_VERSION, ...m });

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 2 ** 31;
const isU32 = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < 2 ** 32;

/** Parse and validate; returns null for anything malformed (garbage must never throw). */
export function parseMessage(raw: string): Message | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof m !== 'object' || m === null) return null;
  const o = m as Record<string, unknown>;
  if (o.v !== PROTOCOL_VERSION || typeof o.t !== 'string') return null;
  switch (o.t) {
    case 'hello':
      return typeof o.simVersion === 'string' && typeof o.room === 'string' && typeof o.token === 'string' && (o.role === undefined || o.role === 'host' || o.role === 'guest') && (o.ai === undefined || DIFFICULTIES.includes(o.ai as Difficulty)) && (o.rejoin === undefined || o.rejoin === 'result') && (o.dev === undefined || isDevParams(o.dev)) ? (o as unknown as Message) : null;
    case 'ready':
      return o.ready === undefined || typeof o.ready === 'boolean' ? (o as unknown as Message) : null;
    case 'leave':
      return o as unknown as Message;
    case 'rematch': {
      // Client form has no payload; the server form carries who wants one.
      const w = o.want as Record<string, unknown> | undefined;
      return w === undefined || (typeof w === 'object' && w !== null && typeof w.home === 'boolean' && typeof w.away === 'boolean') ? (o as unknown as Message) : null;
    }
    case 'ping':
    case 'pong':
      return typeof o.ts === 'number' && Number.isFinite(o.ts) ? (o as unknown as Message) : null;
    case 'lobby': {
      const seat = (x: unknown): boolean => typeof x === 'object' && x !== null && typeof (x as LobbySeat).present === 'boolean' && typeof (x as LobbySeat).ready === 'boolean';
      const seats = o.seats as Record<string, unknown> | undefined;
      return isInt(o.n) && (o.phase === 'waiting' || o.phase === 'readyup' || o.phase === 'countdown') && seats !== undefined && seat(seats.home) && seat(seats.away) &&
        isInt(o.remainingMs) && (o.startsInMs === undefined || isInt(o.startsInMs)) && (o.dev === undefined || isDevParams(o.dev)) && (o.you === undefined || o.you === 'home' || o.you === 'away') && (o.ai === undefined || DIFFICULTIES.includes(o.ai as Difficulty))
        ? (o as unknown as Message)
        : null;
    }
    case 'in':
      return Array.isArray(o.frames) && o.frames.length <= 64 && isInt(o.ack) &&
        o.frames.every((f) => Array.isArray(f) && f.length === 2 && isInt(f[0]) && isInt(f[1]) && f[1] < 128) &&
        (o.tick === undefined || isInt(o.tick)) && (o.adv === undefined || (typeof o.adv === 'number' && Number.isFinite(o.adv) && Math.abs(o.adv) < 1e6)) &&
        (o.side === undefined || o.side === 'home' || o.side === 'away') && (o.echo === undefined || isInt(o.echo))
        ? (o as unknown as Message)
        : null;
    case 'hash':
      return isInt(o.tick) && typeof o.h === 'string' && o.h.length <= 64 && isInt(o.e) ? (o as unknown as Message) : null;
    case 'result':
      return isInt(o.tick) && typeof o.h === 'string' ? (o as unknown as Message) : null;
    case 'snapshot':
      return isInt(o.tick) && typeof o.state === 'string' && o.state.length < 2_000_000 ? (o as unknown as Message) : null;
    case 'joined':
      return (o.side === 'home' || o.side === 'away') && typeof o.token === 'string' ? (o as unknown as Message) : null;
    case 'start': {
      const p = o.params as Record<string, unknown> | undefined;
      return p && isU32(p.seed) && typeof p.preset === 'string' && isInt(p.inputDelay) && validAiStyle(p.aiStyle) && (p.dev === undefined || isDevParams(p.dev)) && typeof o.resume === 'boolean' && (o.side === undefined || o.side === 'home' || o.side === 'away') ? (o as unknown as Message) : null;
    }
    case 'conf':
      return isInt(o.from) && Array.isArray(o.ticks) && o.ticks.length <= 4096 &&
        o.ticks.every((t) => Array.isArray(t) && t.length === 3 && t.every((n) => isInt(n)))
        ? (o as unknown as Message)
        : null;
    case 'fill':
      return (o.side === 'home' || o.side === 'away') && isInt(o.from) && isInt(o.to) && o.to >= o.from && o.to - o.from < 100_000 && (o.echo === undefined || isInt(o.echo)) ? (o as unknown as Message) : null;
    case 'desync':
      return isInt(o.tick) && isInt(o.n) ? (o as unknown as Message) : null;
    case 'peer':
      return (o.state === 'gone' || o.state === 'back') && (o.side === 'home' || o.side === 'away') ? (o as unknown as Message) : null;
    case 'end':
      return typeof o.reason === 'string' ? (o as unknown as Message) : null;
    case 'error':
      // An unknown `reason` is dropped (a newer relay), never a reason to throw the error away.
      if (o.reason !== undefined && !JOIN_REFUSALS.includes(o.reason as JoinRefusal)) delete o.reason;
      return typeof o.code === 'string' ? (o as unknown as Message) : null;
    default:
      return null;
  }
}
