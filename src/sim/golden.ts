// Golden replay for cross-engine determinism (Worker D). A fixed list of seeded AI-vs-AI matches
// is run to completion and the match-state hash is recorded every 60 ticks. The same module is
// bundled and run in Chromium (V8), WebKit (JavaScriptCore) and, where available, Firefox
// (SpiderMonkey); any difference in a checkpoint hash is an engine-dependent float result in the
// simulation. No stored reference is needed: Node produces the reference at comparison time.

import { buildCpuIntents } from '../game/ai';
import { PRESETS } from '../game/config';
import { createMatch, hashMatchState, stepMatch } from '../game/match';
import type { Difficulty, Intent, MatchState } from '../game/types';
import { hashState } from './determinism';

const IDLE: Intent = { move: { x: 0, y: 0 } };

export type GoldenCase = { id: string; presetIndex: number; home: Difficulty; away: Difficulty; seed: number };

/** Covers both presets, goals and stoppages, the weakest and strongest AI, and a mirror. */
export const GOLDEN_CASES: readonly GoldenCase[] = [
  { id: 'tide pro-allstar s7', presetIndex: 0, home: 'pro', away: 'allstar', seed: 7 },
  { id: 'grove legend-rookie s11', presetIndex: 1, home: 'legend', away: 'rookie', seed: 11 },
  { id: 'tide legend-legend s3', presetIndex: 0, home: 'legend', away: 'legend', seed: 3 },
  { id: 'grove amateur-pro s5', presetIndex: 1, home: 'amateur', away: 'pro', seed: 5 },
  { id: 'tide rookie-rookie s99', presetIndex: 0, home: 'rookie', away: 'rookie', seed: 99 },
  { id: 'grove allstar-allstar s2026', presetIndex: 1, home: 'allstar', away: 'allstar', seed: 2026 },
];

export type GoldenResult = {
  id: string;
  ticks: number;
  score: { home: number; away: number };
  /** [tick, hashMatchState] every `every` ticks, plus tick 0 and the final tick. */
  checkpoints: [number, string][];
  /** Independent canonical hash of the final state (determinism.ts). */
  finalCanonical: string;
};

export function runGoldenCase(c: GoldenCase, every = 60): GoldenResult {
  const state: MatchState = createMatch(PRESETS[c.presetIndex]!, { difficulty: { home: c.home, away: c.away }, seed: c.seed });
  const checkpoints: [number, string][] = [[0, hashMatchState(state)]];
  let tick = 0;
  while (state.phase !== 'finished' && tick < 20000) {
    const intents = buildCpuIntents(state, { controlHome: true });
    stepMatch(state, intents.get(state.controlledId.home ?? -1) ?? IDLE, intents);
    tick += 1;
    if (tick % every === 0) checkpoints.push([tick, hashMatchState(state)]);
  }
  checkpoints.push([tick, hashMatchState(state)]);
  return { id: c.id, ticks: tick, score: { ...state.score }, checkpoints, finalCanonical: hashState(state) };
}

export const runGolden = (every = 60): GoldenResult[] => GOLDEN_CASES.map((c) => runGoldenCase(c, every));

/**
 * Results of math functions the simulation is NOT supposed to depend on, as exact strings.
 * Engines may legitimately differ here (hypot, trig, pow, exp); a difference in this block with
 * identical golden hashes confirms the sim avoids them, and a golden mismatch plus a difference
 * here points at which function leaked in.
 */
export function mathProbe(): Record<string, string> {
  const inputs = [0.1, 0.5, 1, 1.5, 2.3, 7.77, 123.456, 0.001];
  const out: Record<string, string> = {};
  for (const x of inputs) {
    out[`sqrt(${x})`] = String(Math.sqrt(x));
    out[`hypot(${x},3)`] = String(Math.hypot(x, 3));
    out[`sin(${x})`] = String(Math.sin(x));
    out[`cos(${x})`] = String(Math.cos(x));
    out[`atan2(${x},2)`] = String(Math.atan2(x, 2));
    out[`pow(${x},0.5)`] = String(Math.pow(x, 0.5));
    out[`pow(${x},1.7)`] = String(Math.pow(x, 1.7));
    out[`exp(${x})`] = String(Math.exp(x));
    out[`log(${x})`] = String(Math.log(x));
    out[`tan(${x})`] = String(Math.tan(x));
    out[`cbrt(${x})`] = String(Math.cbrt(x));
  }
  out['0.1+0.2'] = String(0.1 + 0.2);
  out['fround(1.1)'] = String(Math.fround(1.1));
  out['imul'] = String(Math.imul(2654435761, 0x7fffffff));
  return out;
}

export type GoldenReport = { engine: string; results: GoldenResult[]; probe: Record<string, string>; ms: number };

export function runGoldenReport(engine: string): GoldenReport {
  const t0 = Date.now();
  const results = runGolden();
  return { engine, results, probe: mathProbe(), ms: Date.now() - t0 };
}

export type Divergence = { id: string; tick: number; reference: string; actual: string };

/** First differing checkpoint (or length/score mismatch) per case; empty = identical. */
export function compareGolden(reference: readonly GoldenResult[], actual: readonly GoldenResult[]): Divergence[] {
  const out: Divergence[] = [];
  for (const ref of reference) {
    const got = actual.find((a) => a.id === ref.id);
    if (!got) {
      out.push({ id: ref.id, tick: -1, reference: 'case present', actual: 'missing' });
      continue;
    }
    const n = Math.max(ref.checkpoints.length, got.checkpoints.length);
    let found = false;
    for (let i = 0; i < n; i += 1) {
      const a = ref.checkpoints[i];
      const b = got.checkpoints[i];
      if (!a || !b || a[0] !== b[0] || a[1] !== b[1]) {
        out.push({ id: ref.id, tick: (a ?? b)![0], reference: a ? a[1] : 'none', actual: b ? b[1] : 'none' });
        found = true;
        break;
      }
    }
    if (!found && ref.finalCanonical !== got.finalCanonical) out.push({ id: ref.id, tick: ref.ticks, reference: ref.finalCanonical, actual: got.finalCanonical });
  }
  return out;
}

/** Keys of the math probe that differ between two engines. */
export const probeDiff = (a: Record<string, string>, b: Record<string, string>): string[] =>
  Object.keys(a).filter((k) => a[k] !== b[k]);
