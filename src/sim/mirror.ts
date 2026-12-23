// Mirror audit for side-symmetry checks (Worker D). The transform itself is the lead's
// src/game/symmetry.ts: x -> COURT.width - x, home <-> away, athlete id i <-> i +/- 5.
// A side-fair simulation is mirror-equivariant: stepMatch(M(s), M(intents)) == M(stepMatch(s, intents)).

import { mirrorIntents as contractMirrorIntents, mirrorMatch } from '../game/symmetry';
import { aiHumans } from '../game/match';
import type { HumanIntents, Intent, MatchState, Team, Vec } from '../game/types';

export { mirrorId } from '../game/symmetry';

/** Mirrored copy (contract mirrorMatch). Compare with playDiffs, which ignores human-control bookkeeping. */
export const mirrorState = (s: Readonly<MatchState>): MatchState => mirrorMatch(s);
export const mirrorIntents = (intents: ReadonlyMap<number, Intent>): Map<number, Intent> => contractMirrorIntents(intents);

/** Play-relevant differences between two states (ignores human-control bookkeeping). */
export function playDiffs(a: Readonly<MatchState>, b: Readonly<MatchState>, eps = 1e-6): string[] {
  const diffs: string[] = [];
  const near = (x: number, y: number) => Math.abs(x - y) <= eps;
  const vec = (label: string, u: Vec, v: Vec) => {
    if (!near(u.x, v.x) || !near(u.y, v.y)) diffs.push(`${label} (${u.x.toFixed(3)},${u.y.toFixed(3)}) vs (${v.x.toFixed(3)},${v.y.toFixed(3)})`);
  };
  const eq = (label: string, u: unknown, v: unknown) => {
    if (JSON.stringify(u) !== JSON.stringify(v)) diffs.push(`${label} ${JSON.stringify(u)} vs ${JSON.stringify(v)}`);
  };
  eq('phase', a.phase, b.phase);
  eq('score', a.score, b.score);
  eq('stats', a.stats, b.stats);
  eq('ball.carrierId', a.ball.carrierId, b.ball.carrierId);
  eq('ball.intendedReceiverId', a.ball.intendedReceiverId, b.ball.intendedReceiverId);
  eq('ball.pickupBlocked', [a.ball.pickupBlockedId, a.ball.pickupBlockedTicks], [b.ball.pickupBlockedId, b.ball.pickupBlockedTicks]);
  vec('ball.position', a.ball.position, b.ball.position);
  vec('ball.velocity', a.ball.velocity, b.ball.velocity);
  const byId = new Map(b.athletes.map((x) => [x.id, x] as const));
  for (const x of a.athletes) {
    const y = byId.get(x.id);
    if (!y) {
      diffs.push(`athlete ${x.id} missing`);
      continue;
    }
    vec(`athlete ${x.id} position`, x.position, y.position);
    vec(`athlete ${x.id} velocity`, x.velocity, y.velocity);
    vec(`athlete ${x.id} facing`, x.facing, y.facing);
    if (!near(x.stamina, y.stamina)) diffs.push(`athlete ${x.id} stamina ${x.stamina} vs ${y.stamina}`);
    eq(`athlete ${x.id} recoveryTicks`, x.recoveryTicks, y.recoveryTicks);
  }
  return diffs;
}

// ---------------------------------------------------------------------------
// Audit: step a real AI-vs-AI match and its mirror image in lockstep.

export type MirrorKind = 'pickup tie' | 'action race' | 'other';

export type MirrorAudit = {
  matches: number;
  ticks: number;
  mismatches: number;
  byKind: Record<MirrorKind, number>;
  /** Which team the ID-order resolution favored, per mismatch (from the original match's view). */
  favored: Record<Team, number>;
  examples: string[];
};

type AuditEngine = {
  createMatch(preset: MatchState['preset'], setup: { difficulty: MatchState['difficulty']; seed: number }): MatchState;
  stepMatch(state: MatchState, human: Intent | HumanIntents, cpu: ReadonlyMap<number, Intent>): void;
  buildCpuIntents(state: Readonly<MatchState>, opts: { controlHome: boolean }): ReadonlyMap<number, Intent>;
};

const IDLE: Intent = { move: { x: 0, y: 0 } };

/**
 * For each setup, at every tick: step the match, step a mirrored copy with mirrored intents, and
 * compare. Each mismatch is classified and the copy is resynced so ticks are judged independently.
 * `favored` = the team that came out ahead in the original relative to the mirrored outcome
 * (took the ball, or had its action land).
 */
export function auditMirror(
  engine: AuditEngine,
  setups: readonly { preset: MatchState['preset']; difficulty: MatchState['difficulty']; seed: number }[],
  maxExamples = 5,
): MirrorAudit {
  const audit: MirrorAudit = {
    matches: setups.length,
    ticks: 0,
    mismatches: 0,
    byKind: { 'pickup tie': 0, 'action race': 0, other: 0 },
    favored: { home: 0, away: 0 },
    examples: [],
  };
  for (const setup of setups) {
    const s = engine.createMatch(setup.preset, { difficulty: setup.difficulty, seed: setup.seed });
    while (s.phase !== 'finished') {
      const intents = engine.buildCpuIntents(s, { controlHome: true });
      const m = mirrorState(s);
      const mi = mirrorIntents(intents);
      const prevCarrier = s.ball.carrierId;
      engine.stepMatch(s, aiHumans(s, intents), intents);
      engine.stepMatch(m, aiHumans(m, mi), mi);
      audit.ticks += 1;
      const expected = mirrorState(s);
      const diffs = playDiffs(expected, m);
      if (diffs.length === 0) continue;
      audit.mismatches += 1;
      // Mirrored-run outcome mapped back into the original's frame.
      const back = mirrorState(m);
      let kind: MirrorKind = 'other';
      let favored: Team | null = null;
      const teamOf = (st: Readonly<MatchState>, id: number | null) => st.athletes.find((a) => a.id === id)?.team ?? null;
      if (prevCarrier === null && s.ball.carrierId !== back.ball.carrierId) {
        kind = 'pickup tie';
        favored = teamOf(s, s.ball.carrierId) ?? (teamOf(back, back.ball.carrierId) === 'home' ? 'away' : 'home');
      } else if (JSON.stringify(expected.stats) !== JSON.stringify(m.stats)) {
        kind = 'action race';
        // The side whose action counted in the original but not in the mirror image.
        const gain = (t: Team) =>
          s.stats[t].checks - back.stats[t].checks + s.stats[t].passes - back.stats[t].passes + s.stats[t].shots - back.stats[t].shots;
        favored = gain('home') > gain('away') ? 'home' : gain('away') > gain('home') ? 'away' : null;
      }
      audit.byKind[kind] += 1;
      if (favored) audit.favored[favored] += 1;
      if (audit.examples.length < maxExamples) {
        audit.examples.push(
          `seed ${setup.seed} ${setup.preset.id} tick ${s.tick}: ${kind}${favored ? ` (resolved for ${favored})` : ''}; ${diffs.slice(0, 2).join('; ')}`,
        );
      }
      Object.assign(m, mirrorState(s));
    }
  }
  return audit;
}

/**
 * Binomial bound on the home-minus-away split of `n` resolution-order ties. A fair per-tick coin
 * gives |home - away| with standard deviation sqrt(n); 3 sigma, with a floor of 3 for tiny n.
 */
export const tieImbalanceBound = (n: number): number => Math.max(3, 3 * Math.sqrt(n));

/** True when ties are split as a fair coin would split them (within 3 sigma). */
export const tiesBalanced = (favored: { home: number; away: number }): boolean =>
  Math.abs(favored.home - favored.away) <= tieImbalanceBound(favored.home + favored.away);
