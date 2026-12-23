import { describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { analyzeMatch, depthOf, laneOf, zoneOf } from './events';
import { laneEntropy, renderStrategyData } from './strategy';

const setup = { preset: PRESETS[0]!, difficulty: { home: 'allstar' as const, away: 'allstar' as const }, seed: 5 };

describe('event instrumentation', () => {
  const ev = analyzeMatch(setup);

  it('is deterministic', () => {
    expect(analyzeMatch(setup)).toEqual(ev);
  });

  it('matches the simulation counters', () => {
    for (const t of ['home', 'away'] as const) {
      expect(ev.passes.filter((p) => p.team === t)).toHaveLength(ev.stats[t].passes);
      const shots = ev.shots.filter((s) => s.team === t).length + ev.clearances.filter((c) => c.team === t).length;
      expect(shots).toBe(ev.stats[t].shots);
      expect(ev.checkAttempts[t]).toBeGreaterThanOrEqual(ev.stats[t].checks);
    }
    expect(ev.shots.filter((s) => s.outcome === 'goal').length).toBeLessThanOrEqual(ev.score.home + ev.score.away);
    const spellTicks = ev.spells.reduce((s, x) => s + x.ticks, 0);
    expect(spellTicks).toBeLessThanOrEqual(ev.playingTicks);
  });

  it('every counter starts in the own half and ends in a shot', () => {
    for (const c of ev.counters) {
      expect(c.ticks).toBeLessThanOrEqual(8 * 60);
      expect(c.ratio).toBeGreaterThanOrEqual(0.99);
    }
    expect(ev.shots.filter((s) => s.counter)).toHaveLength(ev.counters.length);
  });

  it('renders the data tables', () => {
    const md = renderStrategyData([ev], { levels: ['allstar'], presetIds: [setup.preset.id], seeds: 1 });
    expect(md).toContain('### (a) Turnovers by zone');
    expect(md).toContain('### (c) Counter-attack shape');
  });
});

describe('zones and lanes', () => {
  it('are relative to the team', () => {
    expect(depthOf('home', 100)).toBe(100);
    expect(depthOf('away', 860)).toBe(100);
    expect(zoneOf('home', { x: 60, y: 270 })).toBe('box');
    expect(zoneOf('away', { x: 900, y: 270 })).toBe('box');
    expect(zoneOf('home', { x: 900, y: 270 })).toBe('attThird');
    expect(laneOf(10)).toBe('top');
    expect(laneOf(270)).toBe('center');
    expect(laneEntropy(['top', 'center', 'bottom'])).toBeCloseTo(Math.log2(3), 6);
    expect(laneEntropy(['center', 'center'])).toBe(0);
  });
});
