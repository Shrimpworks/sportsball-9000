import { describe, expect, it } from 'vitest';
import { buildCpuIntents } from '../game/ai';
import { COURT, PRESETS } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { Intent, MatchState } from '../game/types';
import { auditMirror, mirrorIntents, mirrorState, playDiffs, tieImbalanceBound, tiesBalanced } from './mirror';
import { DEFAULT_ENGINE, runMatch, sideBalance, wilson, type MatchRecord } from './runner';
import { identitySwapped, meanTest, normalCdf, renderSideBias, runSideBias, signTest, styleSwapped, summarizeSides } from './sidebias';

const preset = PRESETS[1]!;
const IDLE = { move: { x: 0, y: 0 } };
/** Max share of mirrored ticks where resolution order (not play) decides the outcome. */
const TIE_RATE_CAP = 0.005;

/** Advance an AI-vs-AI match `ticks` steps. */
function advance(state: MatchState, ticks: number): void {
  for (let i = 0; i < ticks && state.phase !== 'finished'; i += 1) {
    const intents = buildCpuIntents(state, { controlHome: true });
    stepMatch(state, intents.get(state.controlledId.home!) ?? IDLE, intents);
  }
}

describe('statistics helpers', () => {
  it('normal CDF and tests behave', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(signTest(50, 50).z).toBe(0);
    expect(signTest(70, 30).z).toBeCloseTo(3.9, 5);
    expect(signTest(70, 30).p).toBeLessThan(0.001);
    const t = meanTest([1, -1, 1, -1]);
    expect(t.mean).toBe(0);
    expect(t.z).toBe(0);
  });
});

describe('side balance', () => {
  const rec = (home: 'pro' | 'legend', away: 'pro' | 'legend', h: number, a: number, seed = 1): MatchRecord =>
    ({ home, away, presetId: 'p', seed, wallMs: 0, result: { score: { home: h, away: a } } }) as unknown as MatchRecord;

  it('wilson interval brackets the proportion', () => {
    const [lo, hi] = wilson(60, 100);
    expect(lo).toBeCloseTo(0.502, 2);
    expect(hi).toBeCloseTo(0.691, 2);
    expect(wilson(0, 0)).toEqual([0, 1]);
  });

  it('cancels level effects by pairing reversed orders and flags a consistent home edge', () => {
    // Legend always wins regardless of side: no side effect.
    const fair = [1, 2, 3, 4].flatMap((seed) => [rec('pro', 'legend', 0, 2, seed), rec('legend', 'pro', 2, 0, seed)]);
    const f = sideBalance(fair);
    expect(f.units).toBe(4);
    expect(f.gap).toBe(0);
    expect(f.significant).toBe(false);
    // Home wins every mirror match: significant home gap.
    const biased = Array.from({ length: 12 }, (_, i) => rec('pro', 'pro', i % 3 === 0 ? 1 : 2, i % 3 === 0 ? 1 : 0, i));
    const b = sideBalance(biased);
    expect(b.gap).toBeGreaterThan(1);
    expect(b.significant).toBe(true);
  });
});

describe('mirror transform', () => {
  it('is an involution', () => {
    const s = createMatch(preset, { difficulty: { home: 'pro', away: 'amateur' }, seed: 5 });
    advance(s, 400);
    expect(playDiffs(mirrorState(mirrorState(s)), s)).toEqual([]);
    expect(mirrorState(mirrorState(s)).controlledId.home).toBe(s.controlledId.home);
  });

  it('maps kickoff onto itself with teams swapped', () => {
    const s = createMatch(preset, { difficulty: { home: 'pro', away: 'pro' }, seed: 1 });
    const m = mirrorState(s);
    expect(playDiffs(m, s)).toEqual([]);
    expect(m.ball.position.x).toBe(COURT.width - s.ball.position.x);
  });
});

describe('side symmetry of the simulation step', () => {
  it('geometry and physics are mirror-equivariant: a mirrored step gives the mirrored result except for ties', () => {
    // Only resolution-order ties (simultaneous pickups or pass/shot-vs-check races) may differ.
    // Seeds 3 and 6 on both presets are the worst observed cases (up to 10 ties per ~5.6k-tick match).
    const setups = [3, 6].flatMap((seed) =>
      PRESETS.map((p) => ({ preset: p, difficulty: { home: 'pro' as const, away: 'pro' as const }, seed })),
    );
    const audit = auditMirror(DEFAULT_ENGINE, setups);
    expect(audit.ticks).toBeGreaterThan(20_000);
    // Any non-tie difference is a geometry or physics asymmetry: never allowed.
    expect(audit.byKind.other).toBe(0);
    // Ties are a rate, not a count, so the bound holds as AI changes alter ball traffic.
    // Observed 0.05-0.18% of ticks (worst 0.18%); the cap leaves ~2.8x margin over the worst.
    expect(audit.mismatches / audit.ticks).toBeLessThanOrEqual(TIE_RATE_CAP);
  });

  it('the audit flags a geometry asymmetry as a non-tie difference', () => {
    // Home athletes drift 0.5 units right each tick; the mirror image does not (it is the away side).
    const skewed = {
      ...DEFAULT_ENGINE,
      stepMatch(state: MatchState, human: Intent, cpu: ReadonlyMap<number, Intent>) {
        stepMatch(state, human, cpu);
        for (const a of state.athletes) if (a.team === 'home') a.position = { x: a.position.x + 0.5, y: a.position.y };
      },
    };
    const audit = auditMirror(skewed, [{ preset, difficulty: { home: 'pro', away: 'pro' }, seed: 3 }]);
    expect(audit.byKind.other).toBeGreaterThan(0);
    expect(audit.mismatches / audit.ticks).toBeGreaterThan(TIE_RATE_CAP);
  });

  it('one generic step is exactly mirrored', () => {
    const s = createMatch(preset, { difficulty: { home: 'allstar', away: 'pro' }, seed: 9 });
    advance(s, 300);
    const intents = buildCpuIntents(s, { controlHome: true });
    const m = mirrorState(s);
    const mi = mirrorIntents(intents);
    stepMatch(s, intents.get(s.controlledId.home!) ?? IDLE, intents);
    stepMatch(m, mi.get(m.controlledId.home!) ?? IDLE, mi);
    expect(playDiffs(mirrorState(s), m)).toEqual([]);
  });

  // Regression guard for the ID-order tie bias (docs/sim-report.md, Side bias). Ties must not
  // systematically go to one side. Statistical, not fixed-seed: a fair coin splits n ties with
  // |home - away| ~ sqrt(n), so the bound is 3 sigma (floor 3). 12 matches give ~60-100 ties.
  it('resolution-order ties do not systematically favor home', () => {
    const audit = auditMirror(
      DEFAULT_ENGINE,
      [1, 2, 3, 4, 5, 6].flatMap((seed) =>
        PRESETS.map((p) => ({ preset: p, difficulty: { home: 'pro' as const, away: 'pro' as const }, seed })),
      ),
    );
    const { home, away } = audit.favored;
    expect(home + away, 'enough ties to judge').toBeGreaterThan(20);
    expect(audit.byKind.other).toBe(0);
    expect(Math.abs(home - away), `home ${home} / away ${away}`).toBeLessThanOrEqual(tieImbalanceBound(home + away));
  }, 60_000);

  it('the tie bound accepts coin-like splits and rejects ID-order resolution', () => {
    expect(tiesBalanced({ home: 4, away: 17 })).toBe(true); // lead's reshuffled 4-match sample: |13| <= 13.7
    expect(tiesBalanced({ home: 8, away: 13 })).toBe(true);
    expect(tiesBalanced({ home: 0, away: 0 })).toBe(true);
    expect(tiesBalanced({ home: 43, away: 0 })).toBe(false); // the pre-fix ID-order engine: every tie to home
    expect(tiesBalanced({ home: 36, away: 0 })).toBe(false);
    expect(tiesBalanced({ home: 30, away: 10 })).toBe(false); // |20| > 3*sqrt(40) = 19
    expect(tiesBalanced({ home: 0, away: 10 })).toBe(false); // either side
    expect(tieImbalanceBound(1)).toBe(3);
    expect(tieImbalanceBound(100)).toBe(30);
  });

  it('a simulated ID-order resolution fails the bound over many audits', () => {
    // Model of the old rule: the lower id (home) wins every resolution tie, so each tie is
    // booked for home. Even a modest number of ties must break the 3-sigma bound.
    for (const ties of [12, 25, 60, 100]) expect(tiesBalanced({ home: ties, away: 0 })).toBe(false);
    // A fair coin passes at the same sizes in the typical case.
    for (const ties of [12, 25, 60, 100]) expect(tiesBalanced({ home: Math.ceil(ties / 2), away: Math.floor(ties / 2) })).toBe(true);
  });
});

describe('side-bias study', () => {
  it('records goals and kickoffs consistently with the score', () => {
    const r = runMatch({ preset, difficulty: { home: 'legend', away: 'rookie' }, seed: 4 });
    expect(r.probes.goals.filter((g) => g.team === 'home')).toHaveLength(r.score.home);
    expect(r.probes.goals.filter((g) => g.team === 'away')).toHaveLength(r.score.away);
    const kickoffs = r.probes.kickoffs.home + r.probes.kickoffs.away + r.probes.kickoffs.none;
    expect(kickoffs).toBe(1 + r.score.home + r.score.away);
  });

  it('runs mirror and swapped-level cells and renders a verdict', () => {
    const data = runSideBias({ levels: ['rookie', 'amateur'], seeds: 1, pairSeeds: 1, auditSeeds: 0 });
    expect(data.mirror).toHaveLength(2 * PRESETS.length);
    expect(data.identity).toEqual({ matches: 2 * PRESETS.length, identical: 2 * PRESETS.length });
    expect(data.mirror.every((r) => r.home === r.away)).toBe(true);
    expect(data.swapped).toHaveLength(2 * PRESETS.length);
    const md = renderSideBias(data);
    expect(md).toContain('## Side bias');
    expect(md).toMatch(/\*\*Verdict: /);
    expect(summarizeSides(data.mirror).matches).toBe(data.mirror.length);
  });

  it('identity-swapped presets give identical matches (names and colors are cosmetic)', () => {
    const p = PRESETS[0]!;
    const q = identitySwapped(p);
    expect(q.home).toEqual(p.away);
    expect(q.awayStyle).toBe(p.awayStyle);
    const a = runMatch({ preset: p, difficulty: { home: 'pro', away: 'pro' }, seed: 2 });
    const b = runMatch({ preset: q, difficulty: { home: 'pro', away: 'pro' }, seed: 2 });
    expect(b.score).toEqual(a.score);
    expect(b.stats).toEqual(a.stats);
  });

  it('style-swapped presets only flip awayStyle', () => {
    const p = PRESETS[0]!;
    const q = styleSwapped(p);
    expect(q.awayStyle).not.toBe(p.awayStyle);
    expect({ ...q, id: p.id, awayStyle: p.awayStyle }).toEqual(p);
  });
});
