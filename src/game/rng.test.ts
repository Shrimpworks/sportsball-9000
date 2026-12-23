import { describe, expect, it } from 'vitest';
import { createRng, noise, randomSeed, signedNoise } from './rng';

describe('rng', () => {
  it('noise is pure, in range and key-sensitive', () => {
    expect(noise(7, 1, 2, 3)).toBe(noise(7, 1, 2, 3));
    expect(noise(7, 1, 2, 3)).not.toBe(noise(7, 1, 2, 4));
    expect(noise(7, 1, 2)).not.toBe(noise(8, 1, 2));
    for (let i = 0; i < 1000; i++) {
      const v = noise(42, i);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      const s = signedNoise(42, i);
      expect(s).toBeGreaterThanOrEqual(-1);
      expect(s).toBeLessThan(1);
    }
  });

  it('noise is roughly uniform', () => {
    let sum = 0;
    for (let i = 0; i < 10000; i++) sum += noise(1, i);
    expect(sum / 10000).toBeGreaterThan(0.47);
    expect(sum / 10000).toBeLessThan(0.53);
  });

  it('createRng is reproducible per seed', () => {
    const a = createRng(123);
    const b = createRng(123);
    const c = createRng(124);
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(c()).not.toBe(xs[0]);
  });

  it('randomSeed maps [0,1) to a uint32', () => {
    expect(randomSeed(() => 0)).toBe(0);
    expect(randomSeed(() => 0.999999999)).toBeLessThanOrEqual(4294967295);
  });
});
