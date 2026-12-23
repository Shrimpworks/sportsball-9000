import { describe, expect, it } from 'vitest';
import {
  AI_STYLES,
  attackPhase,
  BOX_SPOT_DEPTH,
  DEFAULT_AI_STYLE,
  findHole,
  isAiStyle,
  PASS_WEIGHTS,
  passScore,
  possessionOf,
  type PassFeatures,
} from './ai-style';
import aiStyleSource from './ai-style.ts?raw';
import { PRESETS } from './config';
import { fixtureMatch } from './fixture';
import type { MatchState } from './types';

const preset = PRESETS[0]!;

/** Home attacks right. Place an athlete by id. */
const place = (s: MatchState, id: number, x: number, y: number): void => {
  s.athletes.find((a) => a.id === id)!.position = { x, y };
};
/** Give the ball to an athlete at its current position. */
const carry = (s: MatchState, id: number): void => {
  const a = s.athletes.find((x) => x.id === id)!;
  s.ball.carrierId = id;
  s.ball.position = { ...a.position };
  s.ball.velocity = { x: 0, y: 0 };
};

describe('AI style type', () => {
  it('has the standard default and recognises only known styles', () => {
    expect(DEFAULT_AI_STYLE).toBe('standard');
    expect(AI_STYLES).toEqual(['standard', 'attacking']);
    expect(isAiStyle('attacking')).toBe(true);
    expect(isAiStyle('monster')).toBe(false);
    expect(isAiStyle(null)).toBe(false);
  });
});

/**
 * Home carrier 2 at (700, 270), attacking right. Away outfielders 7-10, home teammates 3-5.
 * Each scenario places everyone explicitly so exactly one hole trigger is in play.
 */
describe('findHole', () => {
  const base = (): MatchState => {
    const s = fixtureMatch(preset);
    place(s, 2, 700, 270);
    carry(s, 2);
    return s;
  };

  it('finds nothing while the ball is too deep in its own half', () => {
    const s = fixtureMatch(preset);
    carry(s, 2);
    expect(findHole(s, 'home').open).toBe(false);
  });

  it('finds an open lane to the box when no defender is near the line', () => {
    const s = base();
    for (const [id, x, y] of [[7, 300, 100], [8, 300, 440], [9, 280, 200], [10, 280, 340]] as const) place(s, id, x, y);
    const hole = findHole(s, 'home');
    expect(hole).toMatchObject({ open: true, why: 'lane' });
    expect(hole.spot).toEqual({ x: BOX_SPOT_DEPTH, y: 270 });
  });

  it('finds a numerical advantage when the lane is blocked', () => {
    const s = base();
    // Attackers: carrier plus 3 teammates level or ahead; defenders: one in the zone, on the lane.
    for (const [id, x, y] of [[3, 690, 120], [4, 690, 420], [5, 680, 270]] as const) place(s, id, x, y);
    for (const [id, x, y] of [[7, 770, 270], [8, 500, 100], [9, 500, 440], [10, 480, 270]] as const) place(s, id, x, y);
    expect(findHole(s, 'home')).toMatchObject({ open: true, why: 'numbers' });
    expect(findHole(s, 'home').numbers).toBeGreaterThanOrEqual(1);
  });

  it('finds a gap between defenders in the final third and aims at it', () => {
    const s = base();
    // Home teammates stay back, so no numerical advantage; one defender on the lane, one high.
    for (const [id, x, y] of [[3, 300, 120], [4, 300, 420], [5, 250, 270]] as const) place(s, id, x, y);
    for (const [id, x, y] of [[7, 770, 270], [8, 760, 100], [9, 300, 200], [10, 300, 340]] as const) place(s, id, x, y);
    const hole = findHole(s, 'home');
    expect(hole).toMatchObject({ open: true, why: 'gap' });
    // The widest opening is below the defender on the lane (y 270 to the bottom board).
    expect(hole.spot.y).toBeGreaterThan(330);
  });

  it('finds no hole against a tight, compact defence', () => {
    const s = base();
    for (const [id, x, y] of [[3, 300, 120], [4, 300, 420], [5, 250, 270]] as const) place(s, id, x, y);
    for (const [id, x, y] of [[7, 760, 120], [8, 760, 215], [9, 760, 300], [10, 760, 410]] as const) place(s, id, x, y);
    expect(findHole(s, 'home')).toMatchObject({ open: false, why: 'none' });
  });

  it('keeps the swarm on with looser thresholds once runners are already in the box (hysteresis)', () => {
    const s = base();
    for (const [id, x, y] of [[7, 760, 120], [8, 760, 215], [9, 760, 300], [10, 760, 410]] as const) place(s, id, x, y);
    // The nearest defender is 30 units off the lane: not enough on its own (needs 34).
    for (const [id, x, y] of [[3, 300, 120], [4, 300, 420], [5, 250, 270]] as const) place(s, id, x, y);
    expect(findHole(s, 'home').open).toBe(false);
    // Two runners in the box lower the lane requirement to 24, so the same lane now counts.
    place(s, 3, 800, 200);
    place(s, 4, 800, 340);
    const withRunners = findHole(s, 'home');
    expect(withRunners.runnersInBox).toBe(2);
    expect(withRunners).toMatchObject({ open: true, why: 'lane' });
  });

  it('is mirror-exact: the away team gets the same hole from the mirrored layout', () => {
    const s = base();
    for (const [id, x, y] of [[7, 300, 100], [8, 300, 440], [9, 280, 200], [10, 280, 340]] as const) place(s, id, x, y);
    const m = fixtureMatch(preset);
    // Away carrier 7 at (260, 270) attacking left, home outfielders out of the way on the right.
    place(m, 7, 260, 270);
    carry(m, 7);
    for (const [id, x, y] of [[2, 660, 100], [3, 660, 440], [4, 680, 200], [5, 680, 340]] as const) place(m, id, x, y);
    const a = findHole(s, 'home');
    const b = findHole(m, 'away');
    expect([b.open, b.why]).toEqual([a.open, a.why]);
    expect(b.spot).toEqual({ x: 960 - a.spot.x, y: a.spot.y });
  });
});

describe('attackPhase', () => {
  it('is defend whenever the other team has the ball, and when nobody does', () => {
    const s = fixtureMatch(preset);
    carry(s, 7);
    expect(attackPhase(s, 'home')).toBe('defend');
    expect(attackPhase(s, 'away')).not.toBe('defend');
    const loose = fixtureMatch(preset);
    expect(possessionOf(loose)).toBeNull();
    expect(attackPhase(loose, 'home')).toBe('defend');
  });

  it('counts the intended receiver of a pass in flight as possession', () => {
    const s = fixtureMatch(preset);
    s.ball.intendedReceiverId = 3;
    expect(possessionOf(s)).toBe('home');
  });

  it('is swarm with a hole, counter on a break with a runner and few defenders back, otherwise build', () => {
    // swarm: open lane.
    const swarm = fixtureMatch(preset);
    place(swarm, 2, 700, 270);
    carry(swarm, 2);
    for (const [id, x, y] of [[7, 300, 100], [8, 300, 440], [9, 280, 200], [10, 280, 340]] as const) place(swarm, id, x, y);
    expect(attackPhase(swarm, 'home')).toBe('swarm');

    // counter: the carrier is in its own half, a runner is ahead, only two defenders are goal-side.
    const counter = fixtureMatch(preset);
    place(counter, 5, 250, 270);
    carry(counter, 5);
    place(counter, 2, 450, 200);
    for (const [id, x, y] of [[7, 700, 150], [8, 700, 400], [9, 150, 100], [10, 150, 440]] as const) place(counter, id, x, y);
    expect(attackPhase(counter, 'home')).toBe('counter');

    // build: the carrier is deep in a settled defence with no runner ahead and many goal-side.
    const build = fixtureMatch(preset);
    place(build, 5, 400, 270);
    carry(build, 5);
    for (const [id, x, y] of [[2, 300, 150], [3, 300, 390], [4, 200, 270]] as const) place(build, id, x, y);
    expect(attackPhase(build, 'home')).toBe('build');
  });

  it('a counter needs runners to match the defenders back: two runners allow four defenders goal-side', () => {
    const s = fixtureMatch(preset);
    place(s, 5, 250, 270);
    carry(s, 5);
    place(s, 2, 150, 200);
    place(s, 3, 150, 340);
    place(s, 4, 150, 100);
    for (const [id, x, y] of [[7, 700, 100], [8, 700, 200], [9, 700, 340], [10, 700, 440]] as const) place(s, id, x, y);
    // Nobody ahead of the ball: no counter, however many defenders are back.
    expect(attackPhase(s, 'home')).toBe('build');
    // One runner is not enough against four defenders goal-side...
    place(s, 2, 450, 200);
    expect(attackPhase(s, 'home')).toBe('build');
    // ...two are.
    place(s, 3, 450, 340);
    expect(attackPhase(s, 'home')).toBe('counter');
  });
});

describe('passScore', () => {
  const pass = (over: Partial<PassFeatures> = {}): PassFeatures => ({
    gain: 80,
    wide: false,
    sameFlank: true,
    lateral: 0,
    distance: 120,
    triangle: false,
    breaks: 0,
    holeProximity: Infinity,
    pressure: Infinity,
    safeOutlet: false,
    phase: 'build',
    ...over,
  });

  it('prefers a short wide pass into a triangle over a long central one of the same gain', () => {
    const tiki = passScore(pass({ wide: true, triangle: true, distance: 110, lateral: 40 }));
    const hoof = passScore(pass({ distance: 290 }));
    expect(tiki).toBeGreaterThan(hoof + 2);
  });

  it('rewards progress and line-breaking, and penalizes a marked receiver', () => {
    expect(passScore(pass({ gain: 160 }))).toBeGreaterThan(passScore(pass({ gain: 40 })));
    expect(passScore(pass({ breaks: 2 }))).toBeGreaterThan(passScore(pass({ breaks: 0 })));
    expect(passScore(pass({ pressure: 20 }))).toBeLessThan(passScore(pass({ pressure: 200 })));
  });

  it('values a safe backward outlet only when the carrier is pressed', () => {
    const backward = pass({ gain: -70, distance: 90, triangle: true });
    expect(passScore({ ...backward, safeOutlet: true })).toBeGreaterThan(passScore(backward) + PASS_WEIGHTS.outlet - 0.01);
  });

  it('rewards working up a flank and charges for a long wing-to-wing switch', () => {
    const along = passScore(pass({ wide: true, sameFlank: true, lateral: 60 }));
    const across = passScore(pass({ wide: true, sameFlank: false, lateral: 330 }));
    expect(along).toBeGreaterThan(across + 2);
    // A short lateral shuffle is free; the cost starts beyond LATERAL_FREE.
    expect(passScore(pass({ lateral: 100 }))).toBeCloseTo(passScore(pass({ lateral: 0 })), 9);
    expect(passScore(pass({ lateral: 280 }))).toBeLessThan(passScore(pass({ lateral: 120 })));
  });

  it('pulls toward the hole in a swarm and ignores the flank bonus there', () => {
    expect(passScore(pass({ holeProximity: 20, phase: 'swarm' }))).toBeGreaterThan(passScore(pass({ phase: 'swarm' })));
    expect(passScore(pass({ wide: true, phase: 'swarm' }))).toBeCloseTo(passScore(pass({ wide: false, phase: 'swarm' })), 9);
    expect(passScore(pass({ wide: true }))).toBeGreaterThan(passScore(pass({ wide: false })));
  });

  it('adds extra weight to vertical progress on the counter', () => {
    expect(passScore(pass({ gain: 150, phase: 'counter' }))).toBeGreaterThan(passScore(pass({ gain: 150, phase: 'build' })));
    expect(passScore(pass({ gain: -50, phase: 'counter' }))).toBeCloseTo(passScore(pass({ gain: -50, phase: 'build' })), 9);
  });
});

describe('ai-style.ts determinism', () => {
  it('uses only exactly specified arithmetic (no hypot, trig, pow, exp, log, clocks, Math.random)', () => {
    const text = aiStyleSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(text).not.toMatch(/Math\.(hypot|sin|cos|tan|atan2?|asin|acos|sinh|cosh|tanh|pow|exp|expm1|log|log1p|log2|log10|cbrt|fround)\b/);
    expect(text).not.toMatch(/\*\*/);
    expect(text).not.toMatch(/Math\.random|Date\.now|new Date|performance\.now/);
  });

  it('is a pure function of the snapshot', () => {
    const s = fixtureMatch(preset);
    place(s, 2, 700, 270);
    carry(s, 2);
    const before = JSON.stringify(s);
    const a = findHole(s, 'home');
    const b = findHole(structuredClone(s), 'home');
    expect(a).toEqual(b);
    expect(JSON.stringify(s)).toBe(before);
  });
});

