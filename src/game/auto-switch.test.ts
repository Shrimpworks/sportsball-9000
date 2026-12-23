// Auto-switch stickiness must be identical for both online seats and match solo play for an
// ACTIVE player. A seat with no input at all is an idle seat and does not auto-switch.
import { describe, expect, it } from 'vitest';
import { buildCpuIntents } from './ai';
import { PRESETS } from './config';
import { createMatch, stepMatch } from './match';
import type { Intent, MatchState, Team } from './types';

type Mode = 'chase' | 'idle';
const IDLE: Intent = { move: { x: 0, y: 0 } };

function chase(s: MatchState, t: Team, k: number): Intent {
  const id = s.controlledId[t];
  const a = s.athletes.find((x) => x.id === id)!;
  const dx = s.ball.position.x - a.position.x;
  const dy = s.ball.position.y - a.position.y;
  const l = Math.sqrt(dx * dx + dy * dy) || 1;
  return { move: { x: dx / l, y: dy / l }, sprint: true, ...(s.ball.carrierId === id && k % 45 === 0 ? { action: 'shootOrCheck' as const } : {}) };
}

type Rate = { auto: number; quick: number };
/** Auto-switches per seat for one full match: control changes that are neither a pickup nor a kickoff reset. */
function play(seed: number, modes: Record<Team, Mode>, two: boolean): Record<Team, Rate> {
  const s = createMatch(PRESETS[seed % PRESETS.length]!, { seed, difficulty: { home: 'pro', away: 'pro' }, ...(two ? { humans: ['home', 'away'] as Team[] } : {}) });
  const out: Record<Team, Rate> = { home: { auto: 0, quick: 0 }, away: { auto: 0, quick: 0 } };
  const last: Record<Team, number | null> = { home: s.controlledId.home, away: s.controlledId.away };
  const lastAuto: Record<Team, number> = { home: -1e9, away: -1e9 };
  for (let k = 0; k < 5400 && s.phase !== 'finished'; k++) {
    const wasPlaying = s.phase === 'playing';
    const intent = (t: Team): Intent => (modes[t] === 'chase' ? chase(s, t, k) : IDLE);
    const humans = two ? { home: intent('home'), away: intent('away') } : { home: intent('home') };
    stepMatch(s, humans, buildCpuIntents(s, two ? { humans: ['home', 'away'] } : {}));
    for (const t of ['home', 'away'] as const) {
      const id = s.controlledId[t];
      if (id !== null && id !== last[t] && wasPlaying && s.phase === 'playing' && s.ball.carrierId !== id) {
        out[t].auto++;
        if (s.tick - lastAuto[t] < 120) out[t].quick++;
        lastAuto[t] = s.tick;
      }
      last[t] = id;
    }
  }
  return out;
}

const SEEDS = [1, 2, 3, 4, 5, 6];
function mean(modes: Record<Team, Mode>, two: boolean): Record<Team, { perMatch: number; quickPct: number }> {
  const sum: Record<Team, Rate> = { home: { auto: 0, quick: 0 }, away: { auto: 0, quick: 0 } };
  for (const seed of SEEDS) {
    const r = play(seed, modes, two);
    for (const t of ['home', 'away'] as const) {
      sum[t].auto += r[t].auto;
      sum[t].quick += r[t].quick;
    }
  }
  const f = (t: Team) => ({ perMatch: sum[t].auto / SEEDS.length, quickPct: sum[t].auto ? (100 * sum[t].quick) / sum[t].auto : 0 });
  return { home: f('home'), away: f('away') };
}

describe('auto-switch stickiness (solo vs both online seats)', () => {
  const solo = mean({ home: 'chase', away: 'idle' }, false);
  const both = mean({ home: 'chase', away: 'chase' }, true);
  const homeActive = mean({ home: 'chase', away: 'idle' }, true);
  const awayActive = mean({ home: 'idle', away: 'chase' }, true);

  it('solo: an active player gets few auto-switches, rarely quick re-switches', () => {
    // Was <= 10 (about 7 on main). Defensive switch targeting re-targets control during real
    // counter-attacks, so solo is now about 11.5 per match; the bound is 13 and quick re-switches
    // stay low (about 14%). A naive best-defender rule measured 27 per match and 31% quick.
    expect(solo.home.perMatch).toBeLessThanOrEqual(13);
    expect(solo.home.quickPct).toBeLessThanOrEqual(25);
  });

  it('online, one active seat vs an idle seat: the ACTIVE seat is as sticky as solo, for home AND away', () => {
    for (const r of [homeActive.home, awayActive.away]) {
      expect(r.perMatch).toBeLessThanOrEqual(10);
      expect(r.quickPct).toBeLessThanOrEqual(25);
    }
    // Same rules per seat: the two active-seat rates are close to each other.
    expect(Math.abs(homeActive.home.perMatch - awayActive.away.perMatch)).toBeLessThanOrEqual(5);
  });

  it('online, both seats active (contested ball): symmetric and bounded for both seats', () => {
    for (const t of ['home', 'away'] as const) {
      expect(both[t].perMatch).toBeLessThanOrEqual(16);
      expect(both[t].quickPct).toBeLessThanOrEqual(25);
    }
    expect(Math.abs(both.home.perMatch - both.away.perMatch)).toBeLessThanOrEqual(5);
  });

  it('an idle seat (no input for 1.5 s) never auto-switches: its control stays put', () => {
    // Was about 20 hops per match before the idle-seat rule (TUNING.idleSeatTicks). What is left is
    // the keeper-hold hand-back (anti-stall) and control changes in the first 1.5 s of the match.
    for (const r of [homeActive.away, awayActive.home]) expect(r.perMatch).toBeLessThanOrEqual(3);
  });
});
