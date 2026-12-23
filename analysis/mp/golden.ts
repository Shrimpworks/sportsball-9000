// Solo golden-hash scenarios for the two-human contract.
// The projection reads both the old (number) and new (per-team record) state shapes, so the
// same hashes must come out before and after the contract change. Used by match.test.ts too.
import { buildCpuIntents } from '../../src/game/ai';
import { PRESETS } from '../../src/game/config';
import { createMatch, hashMatchState, stepMatch } from '../../src/game/match';
import { noise } from '../../src/game/rng';
import type { Intent, MatchState } from '../../src/game/types';

const IDLE: Intent = { move: { x: 0, y: 0 } };
const homeOf = (v: any): any => (v !== null && typeof v === 'object' && 'home' in v ? v.home : v);

/** Behaviour-only projection of a state: everything that decides play, solo (home) view. */
export function projection(s: MatchState): unknown {
  const st: any = s;
  return {
    phase: st.phase, tick: st.tick, ticksRemaining: st.ticksRemaining, stoppageTicks: st.stoppageTicks,
    // holdTicks (keeper control) was added after the goldens were recorded; it is always 0 in AI-vs-AI.
    score: st.score, lastScoringTeam: st.lastScoringTeam, athletes: st.athletes.map(({ holdTicks: _h, ...a }: any) => a), ball: st.ball, stats: st.stats,
    controlled: homeOf(st.controlledId), passTarget: homeOf(st.passTargetId), autoSwitch: homeOf(st.autoSwitch),
  };
}
export const projHash = (s: MatchState): string => hashMatchState(projection(s) as MatchState);

/** Deterministic scripted "human": chases and shoots, with switches, passes, reversals, sprint. */
export function scriptedHuman(s: MatchState, t: number): Intent {
  const me = s.athletes.find((a) => a.id === homeOf((s as any).controlledId))!;
  const ball = s.ball.position;
  const carrying = s.ball.carrierId === me.id;
  const r = (k: number) => noise(s.seed, t, 900 + k);
  let dx = (carrying ? 960 : ball.x) - me.position.x, dy = (carrying ? 270 : ball.y) - me.position.y;
  if (r(0) < 0.04) { dx = -dx; dy = -dy; } // sudden reversal
  if (r(1) < 0.05) { dy = (r(2) - 0.5) * 400; }
  const l = Math.sqrt(dx * dx + dy * dy) || 1;
  const i: Intent = { move: { x: dx / l, y: dy / l }, sprint: r(3) < 0.5 };
  const a = r(4);
  if (a < 0.02) i.action = 'switch';
  else if (a < 0.05) i.action = 'pass';
  else if (a < 0.08) i.action = 'shootOrCheck';
  else if (r(5) < 0.01) i.move = { x: 0, y: 0 };
  return i;
}

export type Golden = { ai: Record<number, string>; solo: Record<number, string> };
/** Tick 1, then every 60 ticks (1 s) to the 5,400 cap. */
export const GOLDEN_TICKS: number[] = [1, ...Array.from({ length: 90 }, (_, i) => (i + 1) * 60)];

export function recordGolden(): Golden {
  const out: Golden = { ai: {}, solo: {} };
  { // spectate-style: AI drives everyone (controlHome), as the session does
    const s = createMatch(PRESETS[1]!, { seed: 11, difficulty: { home: 'pro', away: 'allstar' } });
    for (let t = 1; t <= 5400 && (s.phase as string) !== 'finished'; t += 1) {
      const cpu = buildCpuIntents(s, { controlHome: true });
      stepMatch(s, cpu.get((homeOf((s as any).controlledId)) as number) ?? IDLE, cpu);
      if (GOLDEN_TICKS.includes(t) || (s.phase as string) === 'finished') out.ai[(s.phase as string) === 'finished' ? -1 : t] = projHash(s);
    }
  }
  { // solo play: scripted human on the home slot, AI everywhere else
    const s = createMatch(PRESETS[0]!, { seed: 23, difficulty: { home: 'pro', away: 'pro' } });
    for (let t = 1; t <= 5400 && (s.phase as string) !== 'finished'; t += 1) {
      stepMatch(s, scriptedHuman(s, t), buildCpuIntents(s));
      if (GOLDEN_TICKS.includes(t) || (s.phase as string) === 'finished') out.solo[(s.phase as string) === 'finished' ? -1 : t] = projHash(s);
    }
  }
  return out;
}
declare const process: { argv: readonly string[] };
if (process.argv[1]?.endsWith('golden.ts')) console.log(JSON.stringify(recordGolden(), null, 1));
