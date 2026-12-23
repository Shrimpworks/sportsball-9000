// What the lockstep engine needs from a simulation (lead). The real adapter wraps
// createMatch/stepMatch/buildCpuIntents with two human slots; tests use a toy sim.

import type { Intent } from '../game/types';

export interface LockstepSim {
  /** Number of ticks stepped so far (monotonic except after restore). */
  readonly tick: number;
  /** True once the match is over; step() must then be a no-op. */
  readonly finished: boolean;
  step(home: Intent, away: Intent): void;
  /** Stable state hash (compare across clients). */
  hash(): string;
  /** Serialized state; restore(snapshot()) must give an identical future. */
  snapshot(): string;
  restore(snapshot: string): void;
  /** Fast save point (e.g. structuredClone) for rollback rings; optional (falls back to snapshot/restore). */
  save?(): unknown;
  load?(saved: unknown): void;
  /** Hash of a save() object without loading it (hash a confirmed tick from the ring). */
  hashSaved?(saved: unknown): string;
}
