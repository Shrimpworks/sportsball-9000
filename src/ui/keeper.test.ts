import { describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { fixtureMatch } from '../game/fixture';
import { TUNING } from '../game/match';
import type { MatchState, Team } from '../game/types';
import { keeperHoldView } from './keeper';

const preset = PRESETS[0]!;

/** A state where `team`'s keeper (id 1 home, 6 away) is the controlled athlete, holding for `ticks`. */
function keeperHolding(team: Team, ticks: number): MatchState {
  const s = fixtureMatch(preset);
  const keeper = s.athletes.find((a) => a.team === team && a.role === 'keeper')!;
  s.controlledId = { ...s.controlledId, [team]: keeper.id };
  s.ball.carrierId = keeper.id;
  keeper.holdTicks = ticks;
  return s;
}

describe('keeperHoldView', () => {
  it('is null when nobody holds, the controlled athlete is an outfielder, or the match is not playing', () => {
    expect(keeperHoldView(fixtureMatch(preset), 'home')).toBeNull();
    const s = keeperHolding('home', 100);
    s.controlledId = { ...s.controlledId, home: 2 }; // control went back to an outfielder
    expect(keeperHoldView(s, 'home')).toBeNull();
    const done = keeperHolding('home', 100);
    done.phase = 'goal';
    expect(keeperHoldView(done, 'home')).toBeNull();
    const none = keeperHolding('home', 0);
    expect(keeperHoldView(none, 'home')).toBeNull();
  });

  it('reports the ticks left, whole seconds (rounded up) and the fraction of the hold', () => {
    const full = keeperHoldView(keeperHolding('home', TUNING.keeperHoldTicks), 'home')!;
    expect(full).toEqual({ ticks: 240, seconds: 4, fraction: 1 });
    expect(keeperHoldView(keeperHolding('home', 121), 'home')).toMatchObject({ seconds: 3 });
    expect(keeperHoldView(keeperHolding('home', 120), 'home')).toMatchObject({ seconds: 2, fraction: 0.5 });
    expect(keeperHoldView(keeperHolding('home', 1), 'home')).toMatchObject({ seconds: 1 });
  });

  it('clamps a hold above the tuning value', () => {
    expect(keeperHoldView(keeperHolding('home', 9999), 'home')!.fraction).toBe(1);
  });

  it('follows the SEAT it is asked about, so the away seat works', () => {
    const s = keeperHolding('away', 60);
    expect(keeperHoldView(s, 'away')).toMatchObject({ ticks: 60, seconds: 1 });
    expect(keeperHoldView(s, 'home')).toBeNull();
    // The other team's keeper holding is not YOUR hold.
    const both = keeperHolding('home', 100);
    both.athletes.find((a) => a.id === 6)!.holdTicks = 50;
    both.controlledId = { ...both.controlledId, away: 6 };
    expect(keeperHoldView(both, 'home')).toMatchObject({ ticks: 100 });
    expect(keeperHoldView(both, 'away')).toMatchObject({ ticks: 50 });
  });

  it('is null for a seat with no controlled athlete (AI-vs-AI)', () => {
    const s = keeperHolding('home', 100);
    s.controlledId = { home: null, away: null };
    expect(keeperHoldView(s, 'home')).toBeNull();
  });
});
