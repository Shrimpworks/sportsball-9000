import { describe, expect, it } from 'vitest';
import { compareGolden, GOLDEN_CASES, mathProbe, probeDiff, runGoldenCase, type GoldenResult } from './golden';

describe('golden replay', () => {
  const c = GOLDEN_CASES[3]!;
  const a = runGoldenCase(c);

  it('is deterministic and checkpoints every 60 ticks plus start and end', () => {
    expect(runGoldenCase(c)).toEqual(a);
    expect(a.checkpoints[0]![0]).toBe(0);
    expect(a.checkpoints.at(-1)![0]).toBe(a.ticks);
    expect(a.checkpoints[1]![0]).toBe(60);
    expect(a.ticks).toBeGreaterThanOrEqual(5400);
    expect(a.checkpoints.length).toBeGreaterThan(90);
  });

  it('covers both presets and a range of levels', () => {
    expect(new Set(GOLDEN_CASES.map((x) => x.presetIndex)).size).toBe(2);
    expect(new Set(GOLDEN_CASES.flatMap((x) => [x.home, x.away])).size).toBe(5);
    expect(new Set(GOLDEN_CASES.map((x) => x.id)).size).toBe(GOLDEN_CASES.length);
  });

  it('compareGolden is empty for identical runs and names the first divergent tick', () => {
    expect(compareGolden([a], [structuredClone(a)])).toEqual([]);
    const bad: GoldenResult = structuredClone(a);
    bad.checkpoints[7] = [bad.checkpoints[7]![0], 'deadbeefdeadbe'];
    bad.checkpoints[20] = [bad.checkpoints[20]![0], 'deadbeefdeadbe'];
    const d = compareGolden([a], [bad]);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ id: a.id, tick: a.checkpoints[7]![0], actual: 'deadbeefdeadbe' });
  });

  it('detects a missing case, a shorter replay and a final-state-only difference', () => {
    expect(compareGolden([a], [])[0]!.actual).toBe('missing');
    const short: GoldenResult = { ...a, checkpoints: a.checkpoints.slice(0, 10) };
    expect(compareGolden([a], [short])).toHaveLength(1);
    expect(compareGolden([a], [{ ...a, finalCanonical: 'x' }])[0]!.reference).toBe(a.finalCanonical);
  });

  it('the math probe is stable in-process and flags differences', () => {
    const p = mathProbe();
    expect(mathProbe()).toEqual(p);
    expect(Object.keys(p).length).toBeGreaterThan(50);
    expect(probeDiff(p, { ...p, 'sin(1)': 'x' })).toEqual(['sin(1)'].filter((k) => k in p));
  });
});
