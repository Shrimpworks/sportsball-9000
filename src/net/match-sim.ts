// Real-match adapter for the lockstep engine (lead): two human slots, eight AI athletes
// computed identically on both clients from the same state. No clocks, no randomness.

import { buildCpuIntents } from '../game/ai';
import { DIFFICULTY_PROFILES, PRESETS } from '../game/config';
import { createMatch, hashMatchState, stepMatch } from '../game/match';
import type { Intent, MatchState } from '../game/types';
import type { MatchParams } from './protocol';
import type { LockstepSim } from './sim';

const idle: Intent = { move: { x: 0, y: 0 } };

export class MatchSim implements LockstepSim {
  state: MatchState;

  constructor(params: MatchParams) {
    const preset = PRESETS.find((p) => p.id === params.preset);
    if (!preset) throw new Error(`unknown preset ${params.preset}`);
    // Online: both teams human-controlled; the other eight athletes are AI at the agreed levels.
    this.state = createMatch(preset, { difficulty: params.difficulty, ...(params.aiStyle ? { aiStyle: params.aiStyle } : {}), seed: params.seed, humans: ['home', 'away'] });
  }

  get tick(): number {
    return this.state.tick;
  }
  get finished(): boolean {
    return this.state.phase === 'finished';
  }

  step(home: Intent, away: Intent): void {
    if (this.finished) return;
    // Online both teams have a human, which would pin the AI to the teammate level: use the ROOM level
    // the host picked (state.difficulty, identical on both clients) for every AI athlete instead.
    const level = this.state.difficulty;
    stepMatch(this.state, { home, away }, buildCpuIntents(this.state, { humans: ['home', 'away'], profiles: { home: DIFFICULTY_PROFILES[level.home], away: DIFFICULTY_PROFILES[level.away] } }));
  }

  hash(): string {
    return hashMatchState(this.state);
  }
  snapshot(): string {
    return JSON.stringify(this.state);
  }
  save(): unknown {
    return structuredClone(this.state);
  }
  load(saved: unknown): void {
    this.state = structuredClone(saved as MatchState);
  }
  hashSaved(saved: unknown): string {
    return hashMatchState(saved as MatchState);
  }
  restore(snapshot: string): void {
    this.state = JSON.parse(snapshot) as MatchState;
  }
}

/**
 * Build identity for the `hello` handshake: a hash of a short scripted run of the real engine
 * (sim + AI + config), so ANY behavioural difference between two builds refuses the match.
 */
export function matchSimVersion(): string {
  const sim = new MatchSim({
    seed: 12345,
    preset: PRESETS[0]!.id,
    difficulty: { home: 'pro', away: 'pro' },
    inputDelay: 0,
  });
  const dirs = [idle.move, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }];
  for (let t = 0; t < 180; t++) {
    const a: Intent = { move: dirs[(t >> 3) & 3]! };
    const b: Intent = { move: dirs[(t >> 4) & 3]!, ...(t % 40 === 0 ? { action: 'pass' as const } : {}), ...(t % 7 === 0 ? { sprint: true } : {}) };
    sim.step(a, b);
  }
  return `arena-1:${sim.hash()}`;
}
