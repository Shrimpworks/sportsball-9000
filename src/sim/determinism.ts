// Determinism and resume checks for the authoritative simulation (Worker D).
//
// Online multiplayer needs: same setup + seed + inputs => identical state, and a state that
// survives JSON serialization so a client can resume from a snapshot. This module hashes a
// canonical encoding of MatchState and verifies both properties over a full AI-vs-AI match.

import { buildCpuIntents } from '../game/ai';
import { createMatch, stepMatch } from '../game/match';
import type { Intent, MatchSetup, MatchState } from '../game/types';

const IDLE: Intent = { move: { x: 0, y: 0 } };

/**
 * Canonical JSON: object keys sorted, numbers must be finite, no undefined, functions, Maps,
 * Sets, Dates or class instances. Throws a descriptive error naming the offending path, so a
 * non-serializable field surfaces as a check failure rather than a silent hash difference.
 */
export function canonicalize(value: unknown, path = '$'): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'number':
      if (!Number.isFinite(value)) throw new Error(`non-finite number at ${path}`);
      return Object.is(value, -0) ? '0' : String(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'undefined':
      throw new Error(`undefined at ${path}`);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v, i) => canonicalize(v, `${path}[${i}]`)).join(',')}]`;
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) throw new Error(`non-plain object at ${path}`);
      const obj = value as Record<string, unknown>;
      return `{${Object.keys(obj)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k], `${path}.${k}`)}`)
        .join(',')}}`;
    }
    default:
      throw new Error(`unsupported ${typeof value} at ${path}`);
  }
}

/** cyrb53: 53-bit string hash, returned as 14 hex digits. */
export function hashString(s: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/** Hash of the full match state (canonical encoding, key order independent). */
export const hashState = (state: Readonly<MatchState>): string => hashString(canonicalize(state));

export type DeterminismReport = {
  /** Steps compared. */
  ticks: number;
  /** Hash every this many ticks. */
  every: number;
  /** Two independent runs of the same setup produced identical hashes at every checkpoint. */
  replayOk: boolean;
  /** First checkpoint tick where the replay diverged, if any. */
  replayDivergedAt: number | null;
  /** The state could be canonicalized (finite numbers, no undefined or non-plain values). */
  serializable: boolean;
  serializableError: string | null;
  /** A JSON round-trip of the live state at `resumeAt` kept producing identical hashes to the end. */
  resumeOk: boolean;
  resumeAt: number;
  resumeDivergedAt: number | null;
  finalHash: string;
};

type StepFn = (state: MatchState) => void;

function step(state: MatchState): void {
  const intents = buildCpuIntents(state, { controlHome: true });
  stepMatch(state, intents.get(state.controlledId.home ?? -1) ?? IDLE, intents);
}

/** Runs the match to completion, returning the hash at every checkpoint (and the final one). */
function hashRun(setup: MatchSetup, every: number, stepFn: StepFn): { hashes: [number, string][]; ticks: number } {
  const state = createMatch(setup.preset, { difficulty: setup.difficulty, seed: setup.seed });
  const hashes: [number, string][] = [[0, hashState(state)]];
  let tick = 0;
  while (state.phase !== 'finished' && tick < 20000) {
    stepFn(state);
    tick += 1;
    if (tick % every === 0) hashes.push([tick, hashState(state)]);
  }
  hashes.push([tick, hashState(state)]);
  return { hashes, ticks: tick };
}

/**
 * Replay check (two runs, hash every `every` ticks) and resume check (clone the state through
 * JSON at `resumeAt`, then advance the original and the clone in lockstep).
 */
export function checkDeterminism(setup: MatchSetup, every = 60, resumeAt = 1800, stepFn: StepFn = step): DeterminismReport {
  // Probe: the state must canonicalize after a few steps, otherwise nothing else can be compared.
  const probe = createMatch(setup.preset, { difficulty: setup.difficulty, seed: setup.seed });
  try {
    canonicalize(probe);
    for (let i = 0; i < 5; i += 1) stepFn(probe);
    canonicalize(probe);
  } catch (err) {
    return {
      ticks: 0,
      every,
      replayOk: false,
      replayDivergedAt: 0,
      serializable: false,
      serializableError: err instanceof Error ? err.message : String(err),
      resumeOk: false,
      resumeAt,
      resumeDivergedAt: 0,
      finalHash: '',
    };
  }
  const a = hashRun(setup, every, stepFn);
  const b = hashRun(setup, every, stepFn);
  let replayDivergedAt: number | null = null;
  if (a.hashes.length !== b.hashes.length) replayDivergedAt = Math.min(a.ticks, b.ticks);
  else {
    for (let i = 0; i < a.hashes.length; i += 1) {
      if (a.hashes[i]![1] !== b.hashes[i]![1]) {
        replayDivergedAt = a.hashes[i]![0];
        break;
      }
    }
  }

  let serializable = true;
  let serializableError: string | null = null;
  let resumeDivergedAt: number | null = null;
  const state = createMatch(setup.preset, { difficulty: setup.difficulty, seed: setup.seed });
  let tick = 0;
  while (tick < resumeAt && state.phase !== 'finished') {
    stepFn(state);
    tick += 1;
  }
  let clone: MatchState | null = null;
  try {
    clone = JSON.parse(canonicalize(state)) as MatchState;
    if (hashState(clone) !== hashState(state)) resumeDivergedAt = tick;
  } catch (err) {
    serializable = false;
    serializableError = err instanceof Error ? err.message : String(err);
  }
  if (clone && resumeDivergedAt === null) {
    while (state.phase !== 'finished' && tick < 20000) {
      stepFn(state);
      stepFn(clone);
      tick += 1;
      if (tick % every === 0 && hashState(state) !== hashState(clone)) {
        resumeDivergedAt = tick;
        break;
      }
    }
    if (resumeDivergedAt === null && hashState(state) !== hashState(clone)) resumeDivergedAt = tick;
  }
  return {
    ticks: a.ticks,
    every,
    replayOk: replayDivergedAt === null,
    replayDivergedAt,
    serializable,
    serializableError,
    resumeOk: serializable && resumeDivergedAt === null,
    resumeAt,
    resumeDivergedAt,
    finalHash: a.hashes.at(-1)![1],
  };
}
