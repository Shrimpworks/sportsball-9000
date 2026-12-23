import { describe, expect, it } from 'vitest';
import { COURT, GOAL_BOTTOM, GOAL_TOP, MATCH_TICKS, PRESETS, STEP_MS } from './config';
import { fixtureMatch } from './fixture';

describe('shared config', () => {
  it('matches the agreed court and clock', () => {
    expect(COURT).toEqual({ width: 960, height: 540, goalMouth: 132, goalStoppageTicks: 54 });
    expect([GOAL_TOP, GOAL_BOTTOM]).toEqual([204, 336]);
    expect(MATCH_TICKS).toBe(5400);
    expect(STEP_MS).toBeCloseTo(16.667, 3);
  });

  it('has two distinct presets covering both away styles', () => {
    expect(PRESETS).toHaveLength(2);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(2);
    expect(PRESETS.map((p) => p.awayStyle).sort()).toEqual(['compact', 'press']);
  });
});

describe('fixtureMatch', () => {
  const preset = PRESETS[0]!;

  it('is a 0-0 kickoff with ten athletes and a loose center ball', () => {
    const s = fixtureMatch(preset);
    expect(s.phase).toBe('playing');
    expect(s.ticksRemaining).toBe(MATCH_TICKS);
    expect(s.score).toEqual({ home: 0, away: 0 });
    expect(s.athletes).toHaveLength(10);
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.position).toEqual({ x: COURT.width / 2, y: COURT.height / 2 });
  });

  it('has stable unique IDs, one keeper per side, home left and away right', () => {
    const s = fixtureMatch(preset);
    const ids = s.athletes.map((a) => a.id);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const team of ['home', 'away'] as const) {
      const side = s.athletes.filter((a) => a.team === team);
      expect(side).toHaveLength(5);
      expect(side.filter((a) => a.role === 'keeper')).toHaveLength(1);
      for (const a of side) {
        if (team === 'home') expect(a.position.x).toBeLessThan(COURT.width / 2);
        else expect(a.position.x).toBeGreaterThan(COURT.width / 2);
        expect(a.position).toEqual(a.spawn);
      }
    }
  });

  it('controls a home outfielder', () => {
    const s = fixtureMatch(preset);
    const controlled = s.athletes.find((a) => a.id === s.controlledId.home);
    expect(controlled?.team).toBe('home');
    expect(controlled?.role).toBe('field');
  });

  it('returns fresh, unshared state each call', () => {
    const a = fixtureMatch(preset);
    const b = fixtureMatch(preset);
    a.athletes[0]!.position.x = -1;
    a.ball.position.x = -1;
    expect(b.athletes[0]!.position.x).not.toBe(-1);
    expect(b.ball.position.x).not.toBe(-1);
    expect(a.athletes[0]!.spawn.x).not.toBe(-1);
  });
});

describe('difficulty profile contract (strategy phase 1)', () => {
  it('buildUpIQ and attackVariety rise monotonically from 0.2 to 1.0', async () => {
    const { DIFFICULTIES, DIFFICULTY_PROFILES, FIRST_TOUCH_GRACE_TICKS } = await import('./config');
    for (const field of ['buildUpIQ', 'attackVariety'] as const) {
      const vals = DIFFICULTIES.map((d) => DIFFICULTY_PROFILES[d][field]);
      expect(vals[0]).toBeCloseTo(0.2);
      expect(vals.at(-1)).toBeCloseTo(1);
      for (let i = 1; i < vals.length; i++) expect(vals[i]!).toBeGreaterThan(vals[i - 1]!);
    }
    expect(FIRST_TOUCH_GRACE_TICKS).toBe(20);
  });

  it('kickoff fixture starts with no grace', () => {
    expect(fixtureMatch(PRESETS[0]!).athletes.every((a) => a.graceTicks === 0)).toBe(true);
  });
});
