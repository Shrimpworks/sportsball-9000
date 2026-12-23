import { describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { createMatch } from '../game/match';
import type { MatchState } from '../game/types';
import { canonicalize, checkDeterminism, hashState, hashString } from './determinism';

const setup = { preset: PRESETS[0]!, difficulty: { home: 'pro' as const, away: 'allstar' as const }, seed: 3 };

describe('canonicalize and hashing', () => {
  it('is independent of key order and distinguishes values', () => {
    expect(canonicalize({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe(canonicalize({ a: [1, { c: 3, d: 2 }], b: 1 }));
    expect(hashString('a')).not.toBe(hashString('b'));
    const s = createMatch(setup.preset, setup);
    const h = hashState(s);
    s.ball.position = { x: s.ball.position.x + 1e-9, y: s.ball.position.y };
    expect(hashState(s)).not.toBe(h);
  });

  it('rejects state that cannot cross the wire', () => {
    expect(() => canonicalize({ x: NaN })).toThrow(/non-finite number at \$\.x/);
    expect(() => canonicalize({ a: { b: undefined } })).toThrow(/undefined at \$\.a\.b/);
    expect(() => canonicalize({ m: new Map() })).toThrow(/non-plain object/);
    expect(() => canonicalize({ f: () => 1 })).toThrow(/unsupported function/);
  });

  it('a fresh match is serializable', () => {
    expect(() => canonicalize(createMatch(setup.preset, setup))).not.toThrow();
  });
});

describe('checkDeterminism', () => {
  it('passes for the real simulation: replay hashes and JSON resume', () => {
    const r = checkDeterminism(setup);
    expect(r.ticks).toBeGreaterThan(5000);
    expect(r).toMatchObject({ replayOk: true, serializable: true, resumeOk: true, replayDivergedAt: null, resumeDivergedAt: null });
  });

  it('detects a replay divergence (hidden mutable state outside MatchState)', () => {
    let calls = 0;
    const r = checkDeterminism(setup, 60, 1800, (s: MatchState) => {
      calls += 1;
      if (calls === 3000) s.ball.position = { x: s.ball.position.x + 0.5, y: s.ball.position.y };
    });
    expect(r.replayOk).toBe(false);
    expect(r.replayDivergedAt).not.toBeNull();
  });

  it('detects state that is not serializable', () => {
    const r = checkDeterminism(setup, 60, 1800, (s: MatchState) => {
      (s as unknown as { debug: unknown }).debug = new Map();
    });
    expect(r.serializable).toBe(false);
    expect(r.serializableError).toMatch(/non-plain object/);
    expect(r.resumeOk).toBe(false);
  });
});

// Static check for multiplayer readiness: the authoritative game code must not read the clock
// or a random source. All randomness comes from seeded noise (rng.ts) keyed by state.
describe('src/game uses no nondeterministic APIs', () => {
  const files = import.meta.glob('../game/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
  const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const FORBIDDEN: [string, RegExp][] = [
    ['Math.random', /Math\.random\s*\(/],
    ['Date', /\bDate\s*[.(]/],
    ['performance.now', /performance\.now\s*\(/],
    ['crypto random', /crypto\.(getRandomValues|randomUUID)/],
    ['timers', /\b(setTimeout|setInterval|requestAnimationFrame)\s*\(/],
  ];

  it('scans the non-test game sources', () => {
    const sources = Object.entries(files).filter(([f]) => !f.endsWith('.test.ts'));
    expect(sources.length).toBeGreaterThan(5);
    for (const [file, src] of sources) {
      const code = stripComments(src);
      for (const [label, re] of FORBIDDEN) expect(re.test(code), `${file}: ${label}`).toBe(false);
    }
  });
});
