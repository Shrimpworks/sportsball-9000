// Golden replay of a RECORDED two-human input log, for cross-engine determinism checks. The fixture
// holds the match setup and both players' input codes for every tick (what a relay would store). It
// is replayed through the real two-human sim (MatchSim); the match-state hash every 60 ticks is
// compared across engines (Node, Chromium, WebKit, Firefox) by e2e/determinism.spec.ts. There is no
// stored expected hash: the reference is a live Node replay, so a legitimate gameplay change never
// invalidates the fixture. Pure, so the same module bundles for the browser unchanged.

import { MatchSim } from './match-sim';
import { decodeIntent } from './protocol';
import type { Difficulty } from '../game/types';

export type GoldenFixture = {
  version: 1;
  note: string;
  setup: { presetId: string; seed: number; difficulty: Record<'home' | 'away', Difficulty> };
  /** Two bytes (home code, away code) per tick, base64. */
  inputs: string;
  ticks: number;
};

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function b64decode(s: string): number[] {
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const ch of s) {
    if (ch === '=') break;
    acc = (acc << 6) | ALPHABET.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return out;
}

export function b64encode(bytes: readonly number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += ALPHABET[(n >> 18) & 63]! + ALPHABET[(n >> 12) & 63]! + (b === undefined ? '=' : ALPHABET[(n >> 6) & 63]!) + (c === undefined ? '=' : ALPHABET[n & 63]!);
  }
  return out;
}

const newSim = (f: GoldenFixture): MatchSim =>
  new MatchSim({ seed: f.setup.seed, preset: f.setup.presetId, difficulty: f.setup.difficulty, inputDelay: 2 });

/** Replays the log; `every` ticks between hashes; `stopAt` returns early with that tick's state JSON. */
export function replay(f: GoldenFixture, every = 60, stopAt?: number): { checkpoints: [number, string][]; stateJson?: string } {
  const bytes = b64decode(f.inputs);
  const sim = newSim(f);
  const out: [number, string][] = [[0, sim.hash()]];
  if (stopAt === 0) return { checkpoints: out, stateJson: JSON.stringify(sim.state) };
  let tick = 0;
  while (!sim.finished && tick < f.ticks) {
    sim.step(decodeIntent(bytes[tick * 2]!), decodeIntent(bytes[tick * 2 + 1]!));
    tick += 1;
    if (tick % every === 0) out.push([tick, sim.hash()]);
    if (stopAt !== undefined && tick === stopAt) return { checkpoints: out, stateJson: JSON.stringify(sim.state) };
  }
  if (out[out.length - 1]![0] !== tick) out.push([tick, sim.hash()]);
  return { checkpoints: out };
}

export type Mismatch = { tick: number; expected: string; actual: string } | null;

/** First checkpoint whose hash differs (or a length mismatch), else null. */
export function firstMismatch(expected: readonly [number, string][], actual: readonly [number, string][]): Mismatch {
  const n = Math.max(expected.length, actual.length);
  for (let i = 0; i < n; i += 1) {
    const e = expected[i];
    const a = actual[i];
    if (!e || !a || e[0] !== a[0] || e[1] !== a[1]) return { tick: (e ?? a)![0], expected: e ? e[1] : 'none', actual: a ? a[1] : 'none' };
  }
  return null;
}

/** Path and values of the first difference between two JSON states (keys in sorted order). */
export function firstDiff(a: unknown, b: unknown, path = '$'): { path: string; a: unknown; b: unknown } | null {
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return Object.is(a, b) ? null : { path, a, b };
  if (Array.isArray(a) !== Array.isArray(b)) return { path, a: 'array', b: 'object' };
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) {
    const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], Array.isArray(a) ? `${path}[${k}]` : `${path}.${k}`);
    if (d) return d;
  }
  return null;
}
