import { describe, expect, it } from 'vitest';
import { buildCpuIntents, CHECK_TRIGGER_RANGE, type CpuOptions } from './ai';
import { createMatch, hashMatchState, stepMatch, TUNING } from './match';
import {
  COURT,
  DIFFICULTIES,
  DIFFICULTY_PROFILES,
  GOAL_BOTTOM,
  GOAL_LINE_X,
  GOAL_TOP,
  PRESETS,
  TEAMMATE_DIFFICULTY,
} from './config';
import aiSource from './ai.ts?raw';
import { fixtureMatch } from './fixture';
import { findHole } from './ai-style';
import { mirrorIntents, mirrorMatch } from './symmetry';
import type { AiProfile, Athlete, Intent, MatchPreset, MatchState, Team, Vec } from './types';

// Lane tests run against fixture snapshots only; the simulation (match.ts) is not stepped.

const PRESS = PRESETS.find((p) => p.awayStyle === 'press')!;
const COMPACT = PRESETS.find((p) => p.awayStyle === 'compact')!;

/** Deterministic, noise-free profile: decides every tick, never errs, never hesitates. */
const SHARP: AiProfile = {
  reactionTicks: 1,
  checkCadenceTicks: 1,
  aimErrorRad: 0,
  speedScale: 1,
  pressAggression: 0,
  shotRange: 280,
  passWillingness: 1,
  keeperSkill: 1,
  sprintUse: 0,
  mistakeRate: 0,
  buildUpIQ: 1,
  attackVariety: 1,
};
const sharp = (over: Partial<AiProfile> = {}): AiProfile => ({ ...SHARP, ...over });
const both = (p: AiProfile, extra: CpuOptions = {}): CpuOptions => ({ ...extra, profiles: { home: p, away: p } });
const cpu = (s: MatchState, over: Partial<AiProfile> = {}, extra: CpuOptions = {}) =>
  buildCpuIntents(s, both(sharp(over), extra));

const byId = (s: MatchState, id: number): Athlete => {
  const a = s.athletes.find((x) => x.id === id);
  if (!a) throw new Error(`no athlete ${id}`);
  return a;
};

const place = (s: MatchState, id: number, x: number, y: number): void => {
  byId(s, id).position = { x, y };
};

/** Give `id` the ball at its current position. */
const carry = (s: MatchState, id: number): void => {
  s.ball.carrierId = id;
  s.ball.position = { ...byId(s, id).position };
  s.ball.velocity = { x: 0, y: 0 };
};

const dist = (a: Vec, b: Vec): number => Math.hypot(a.x - b.x, a.y - b.y);
const len = (v: Vec): number => Math.hypot(v.x, v.y);
const dot = (a: Vec, b: Vec): number => a.x * b.x + a.y * b.y;
const toward = (from: Vec, to: Vec): Vec => {
  const d = dist(from, to);
  return { x: (to.x - from.x) / d, y: (to.y - from.y) / d };
};
/** Cosine between a move and a direction (0 for a zero move). */
const align = (move: Vec, dir: Vec): number => (len(move) === 0 ? 0 : dot(move, dir) / len(move));
const angle = (a: Vec, b: Vec): number => Math.acos(Math.min(1, Math.max(-1, dot(a, b) / (len(a) * len(b)))));
const mean = (xs: readonly number[]): number => xs.reduce((n, x) => n + x, 0) / xs.length;

const intentOf = (m: ReadonlyMap<number, Intent>, id: number): Intent => {
  const i = m.get(id);
  if (!i) throw new Error(`no intent for ${id}`);
  return i;
};

/** Where a ray from `from` along `dir` crosses the vertical line x = lineX. */
const crossingY = (from: Vec, dir: Vec, lineX: number): number => from.y + (dir.y * (lineX - from.x)) / dir.x;

/** Run `fn` on ticks 0..n-1 of the same snapshot. */
const overTicks = <T>(s: MatchState, n: number, fn: (t: number) => T): T[] => {
  const out: T[] = [];
  for (let t = 0; t < n; t += 1) {
    s.tick = t;
    out.push(fn(t));
  }
  return out;
};

/**
 * Minimal kinematic stand-in for the simulation: moves every athlete along its CPU
 * intent at a fixed speed. The carrier and ball are held still so off-ball shape can be
 * observed. No possession, passing or checks.
 */
const SETTLE_SPEED = 3;
const settle = (s: MatchState, ticks: number, opts: CpuOptions = both(SHARP)): MatchState => {
  for (let t = 0; t < ticks; t += 1) {
    const intents = buildCpuIntents(s, opts);
    for (const a of s.athletes) {
      const i = intents.get(a.id);
      if (!i || a.id === s.ball.carrierId) continue;
      a.position = {
        x: Math.min(COURT.width, Math.max(0, a.position.x + i.move.x * SETTLE_SPEED)),
        y: Math.min(COURT.height, Math.max(0, a.position.y + i.move.y * SETTLE_SPEED)),
      };
    }
    s.tick += 1;
  }
  return s;
};

const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
};

/** Away has the ball deep in home territory; the human (2) is the nearest home athlete. */
const homeDefending = (preset: MatchPreset): MatchState => {
  const s = fixtureMatch(preset);
  place(s, 7, 330, 260);
  carry(s, 7);
  return s;
};

/** Home (AI athlete 2) has the ball deep in away territory. Mirror of homeDefending. */
const awayDefending = (preset: MatchPreset): MatchState => {
  const s = fixtureMatch(preset);
  s.controlledId.home = 4;
  place(s, 2, COURT.width - 330, 260);
  carry(s, 2);
  return s;
};

/** Away carrier 7 pressed by home 2, with an open teammate 8 ahead and a clear lane to it. */
const pressuredCarrier = (): MatchState => {
  const s = fixtureMatch(PRESS);
  place(s, 7, 560, 270);
  carry(s, 7);
  place(s, 2, 540, 285);
  place(s, 8, 430, 150);
  return s;
};

const fieldIds = (s: MatchState, team: Team): number[] =>
  s.athletes.filter((a) => a.team === team && a.role === 'field').map((a) => a.id);

describe('buildCpuIntents — contract', () => {
  it('emits an intent for every athlete except the human-controlled one', () => {
    const s = fixtureMatch(PRESS);
    const intents = buildCpuIntents(s);
    const ids = [...intents.keys()].sort((a, b) => a - b);
    expect(ids).toEqual(s.athletes.map((a) => a.id).filter((id) => id !== s.controlledId.home));
  });

  it('follows the controlled id when it changes', () => {
    const s = fixtureMatch(PRESS);
    s.controlledId.home = 4;
    const intents = buildCpuIntents(s);
    expect(intents.has(4)).toBe(false);
    expect(intents.has(2)).toBe(true);
  });

  it('drives all ten athletes, including the controlled one, with controlHome', () => {
    const s = fixtureMatch(PRESS);
    const intents = cpu(s, {}, { controlHome: true });
    expect(intents.size).toBe(10);
    // The controlled striker is now an ordinary AI athlete: nearest home athlete, so it chases.
    const a2 = byId(s, 2);
    expect(align(intentOf(intents, 2).move, toward(a2.position, s.ball.position))).toBeGreaterThan(0.95);
  });

  it('emits movement of length 0..1 and never a switch', () => {
    for (const s of [fixtureMatch(PRESS), homeDefending(COMPACT), awayDefending(PRESS), pressuredCarrier()]) {
      for (const d of DIFFICULTIES) {
        for (const [, i] of buildCpuIntents(s, both(DIFFICULTY_PROFILES[d], { controlHome: true }))) {
          expect(Number.isFinite(i.move.x) && Number.isFinite(i.move.y)).toBe(true);
          expect(len(i.move)).toBeLessThanOrEqual(1 + 1e-9);
          expect(i.action).not.toBe('switch');
        }
      }
    }
  });

  it('never mutates the snapshot (deep frozen input)', () => {
    const s = homeDefending(PRESS);
    const before = JSON.stringify(s);
    expect(() => buildCpuIntents(deepFreeze(s), { controlHome: true })).not.toThrow();
    expect(JSON.stringify(s)).toBe(before);
  });

  it('idles outside live play', () => {
    for (const phase of ['goal', 'finished'] as const) {
      const s = fixtureMatch(PRESS);
      s.phase = phase;
      expect(buildCpuIntents(s, { controlHome: true }).size).toBe(0);
    }
  });

  it('idles athletes in check recovery', () => {
    const s = homeDefending(PRESS);
    byId(s, 3).recoveryTicks = 20;
    expect(intentOf(buildCpuIntents(s), 3)).toEqual({ move: { x: 0, y: 0 } });
  });

  it('triggers checks inside the simulation check reach', () => {
    expect(CHECK_TRIGGER_RANGE).toBeLessThan(TUNING.checkRange);
  });
});

describe('buildCpuIntents — profiles and determinism', () => {
  const P = DIFFICULTY_PROFILES;
  const run = (opts: CpuOptions) => {
    const s = homeDefending(PRESS);
    s.difficulty = { home: 'rookie', away: 'legend' };
    return overTicks(s, 120, () => [...buildCpuIntents(s, opts).entries()]);
  };

  it('defaults away to its difficulty and home teammates to TEAMMATE_DIFFICULTY', () => {
    expect(TEAMMATE_DIFFICULTY).not.toBe('rookie');
    expect(run({})).toEqual(run({ profiles: { home: P[TEAMMATE_DIFFICULTY], away: P.legend } }));
    expect(run({})).not.toEqual(run({ profiles: { home: P.rookie, away: P.legend } }));
  });

  it('uses the home difficulty for home when controlHome is set', () => {
    const opts = { controlHome: true };
    expect(run(opts)).toEqual(run({ ...opts, profiles: { home: P.rookie, away: P.legend } }));
    expect(run(opts)).not.toEqual(run({ ...opts, profiles: { home: P[TEAMMATE_DIFFICULTY], away: P.legend } }));
  });

  it('a partial override replaces only that side', () => {
    expect(run({ profiles: { home: P.allstar } })).toEqual(run({ profiles: { home: P.allstar, away: P.legend } }));
  });

  it('is deterministic per seed and tick, and the seed matters', () => {
    const go = (seed: number) => {
      const s = awayDefending(COMPACT);
      s.seed = seed;
      return overTicks(s, 300, () => [...buildCpuIntents(s, both(P.rookie, { controlHome: true })).entries()]);
    };
    expect(go(7)).toEqual(go(7));
    expect(go(7)).not.toEqual(go(8));
  });
});

describe('buildCpuIntents — loose ball at kickoff', () => {
  it('sends exactly one AI outfielder per side toward the ball', () => {
    const s = fixtureMatch(PRESS);
    s.controlledId.home = 4;
    const intents = cpu(s);
    for (const team of ['home', 'away'] as const) {
      const chasers = fieldIds(s, team)
        .filter((id) => id !== s.controlledId.home)
        .filter((id) => align(intentOf(intents, id).move, toward(byId(s, id).position, s.ball.position)) > 0.95);
      expect(chasers).toEqual([team === 'home' ? 2 : 7]);
    }
  });

  it('sends a home support chaser even when the human is nearest', () => {
    const s = fixtureMatch(PRESS); // human striker 2 is nearest; 3 and 4 tie next, 3 wins on ID
    const intents = cpu(s);
    const a3 = byId(s, 3);
    expect(align(intentOf(intents, 3).move, toward(a3.position, s.ball.position))).toBeGreaterThan(0.95);
    for (const id of [4, 5]) {
      const a = byId(s, id);
      expect(align(intentOf(intents, id).move, toward(a.position, s.ball.position))).toBeLessThan(0.95);
    }
  });
});

describe('buildCpuIntents — defending', () => {
  it('presses the carrier with the nearest AI defender, even beside the human', () => {
    const s = homeDefending(PRESS); // human 2 is nearest to the carrier at (330,260)
    const presser = byId(s, 3);
    expect(align(intentOf(cpu(s), 3).move, toward(presser.position, s.ball.position))).toBeGreaterThan(0.95);
  });

  it('skips a defender in recovery or locked out of pickup when choosing the pursuer', () => {
    const s = homeDefending(PRESS);
    byId(s, 3).recoveryTicks = 15;
    const intents = cpu(s);
    // With 3 recovering and 2 human, the next nearest home outfielder to (330,260) is 4 at (300,390).
    expect(align(intentOf(intents, 4).move, toward(byId(s, 4).position, s.ball.position))).toBeGreaterThan(0.95);
    expect(align(intentOf(intents, 5).move, toward(byId(s, 5).position, s.ball.position))).toBeLessThan(0.95);

    const loose = fixtureMatch(PRESS);
    loose.controlledId.home = 4;
    loose.ball.pickupBlockedId = 2;
    loose.ball.pickupBlockedTicks = 10;
    const a2 = byId(loose, 2);
    expect(align(intentOf(cpu(loose), 2).move, toward(a2.position, loose.ball.position))).toBeLessThan(0.95);
  });

  it('checks the carrier when in range', () => {
    const s = homeDefending(PRESS);
    place(s, 3, 315, 260);
    expect(intentOf(cpu(s), 3).action).toBe('shootOrCheck');
  });

  it('does not check from out of range', () => {
    expect(intentOf(cpu(homeDefending(PRESS)), 3).action).toBeUndefined();
  });

  for (const preset of [PRESS, COMPACT]) {
    it(`keeps non-pursuers apart and goal-side (${preset.awayStyle})`, () => {
      const s = settle(awayDefending(preset), 240);
      const carrier = byId(s, 2);
      const field = fieldIds(s, 'away').map((id) => byId(s, id));
      const near = field.filter((a) => dist(a.position, carrier.position) < 40);
      expect(near).toHaveLength(1);
      const support = field.filter((a) => !near.includes(a));
      for (let i = 0; i < support.length; i += 1) {
        for (let j = i + 1; j < support.length; j += 1) {
          expect(dist(support[i]!.position, support[j]!.position)).toBeGreaterThan(50);
        }
      }
      for (const a of support) expect(a.position.x).toBeGreaterThan(carrier.position.x - 20);
    });
  }

  it('sits deeper and narrower when compact than when pressing', () => {
    const shape = (preset: MatchPreset) => {
      const s = settle(awayDefending(preset), 240);
      const carrier = byId(s, 2);
      const support = fieldIds(s, 'away')
        .map((id) => byId(s, id))
        .filter((a) => dist(a.position, carrier.position) >= 40);
      const depth = mean(support.map((a) => GOAL_LINE_X.home - a.position.x));
      const ys = support.map((a) => a.position.y);
      return { depth, width: Math.max(...ys) - Math.min(...ys) };
    };
    const press = shape(PRESS);
    const compact = shape(COMPACT);
    expect(compact.depth).toBeLessThan(press.depth);
    expect(compact.width).toBeLessThan(press.width);
  });

  it('home support mirrors away support under the compact spacing', () => {
    const opts = both(SHARP, { controlHome: true });
    const home = settle(homeDefending(COMPACT), 240, opts);
    const away = settle(awayDefending(COMPACT), 240, opts);
    for (const [h, a] of [[3, 8], [4, 9], [5, 10]] as const) {
      const hp = byId(home, h).position;
      const ap = byId(away, a).position;
      expect(Math.abs(hp.x - (COURT.width - ap.x))).toBeLessThan(SETTLE_SPEED + 1);
      expect(Math.abs(hp.y - ap.y)).toBeLessThan(SETTLE_SPEED + 1);
      expect(hp.x).toBeLessThan(330);
    }
  });
});

describe('buildCpuIntents — keepers', () => {
  for (const team of ['home', 'away'] as const) {
    it(`${team} keeper stays near its own goal mouth`, () => {
      const s = fixtureMatch(PRESS);
      s.controlledId.home = 3;
      const keeperId = team === 'home' ? 1 : 6;
      const goalX = team === 'home' ? 0 : COURT.width;
      for (const ball of [
        { x: team === 'home' ? 140 : COURT.width - 140, y: 40 },
        { x: COURT.width - goalX, y: 270 },
      ]) {
        s.ball.position = ball;
        settle(s, 200);
        const k = byId(s, keeperId);
        expect(Math.abs(k.position.x - goalX)).toBeLessThan(60);
        expect(k.position.y).toBeGreaterThanOrEqual(GOAL_TOP);
        expect(k.position.y).toBeLessThanOrEqual(GOAL_BOTTOM);
      }
    });
  }

  it('keeper splits the angle on the line from goal center to the ball', () => {
    const s = fixtureMatch(PRESS);
    s.ball.position = { x: 300, y: 320 };
    settle(s, 120);
    const k = byId(s, 1).position;
    expect(k.y).toBeGreaterThan(272);
    // On the goal-center-to-ball line: y - 270 = (x / 300) * 50.
    expect(Math.abs(k.y - 270 - (k.x / 300) * 50)).toBeLessThan(SETTLE_SPEED + 1);
  });

  it('a skilled keeper steps off its line when the ball is in range', () => {
    const at = (skill: number, ballX: number) => {
      const s = fixtureMatch(PRESS);
      s.ball.position = { x: ballX, y: 270 };
      return settle(s, 120, both(sharp({ keeperSkill: skill }))).athletes[0]!.position.x;
    };
    expect(at(1, 250)).toBeGreaterThan(at(0, 250) + 20);
    expect(Math.abs(at(1, 600) - at(0, 600))).toBeLessThan(5); // arrival deadzone
  });

  it('a less skilled keeper misjudges its spot between decisions', () => {
    const s = fixtureMatch(PRESS);
    s.ball.position = { x: 600, y: 270 };
    const ys = (skill: number) =>
      new Set(overTicks(s, 120, () => intentOf(cpu(s, { keeperSkill: skill, reactionTicks: 10 }), 1).move.y.toFixed(6)));
    expect(ys(1).size).toBe(1);
    expect(ys(0).size).toBeGreaterThan(3);
  });

  it('keeper comes off its line for a loose ball close to goal', () => {
    const s = fixtureMatch(PRESS);
    s.ball.position = { x: 90, y: 280 };
    const k = byId(s, 1);
    expect(align(intentOf(cpu(s), 1).move, toward(k.position, s.ball.position))).toBeGreaterThan(0.95);
  });

  for (const team of ['home', 'away'] as const) {
    it(`${team} keeper clears upfield when it is swarmed and nobody is clear`, () => {
      const home = fixtureMatch(PRESS);
      carry(home, 1);
      place(home, 7, 110, 270); // presses the keeper
      place(home, 8, 300, 170);
      place(home, 9, 300, 370);
      place(home, 10, 420, 270);
      const s = team === 'home' ? home : mirrorMatch(home);
      const keeperId = team === 'home' ? 1 : 6;
      const i = intentOf(cpu(s, { keeperSkill: 0, buildUpIQ: 0.2 }, { controlHome: true }), keeperId);
      expect(i.action).toBe('shootOrCheck');
      expect(Math.sign(i.move.x)).toBe(team === 'home' ? 1 : -1);
      expect(Math.abs(i.move.x)).toBeGreaterThan(0.5);
    });
  }
});

describe('buildCpuIntents — keeper distribution', () => {
  /** Keeper 1 holds the ball; away 7 sits 60 from the defender 5; home 3 is wide and free. */
  const outletScene = (): MatchState => {
    const s = fixtureMatch(PRESS);
    carry(s, 1);
    place(s, 7, 240, 270);
    place(s, 3, 150, 60);
    return s;
  };

  it('rolls out to the outlet that is still clear on arrival, not the nearest', () => {
    // 5 at (180,270) is nearest and open by distance, but 7 closes on it while the ball travels.
    // 3 at (150,60) is projected about 140 clear when the ball arrives.
    const s = outletScene();
    const i = intentOf(cpu(s, { keeperSkill: 1 }), 1);
    expect(i.action).toBe('pass');
    expect(align(i.move, toward(byId(s, 1).position, byId(s, 3).position))).toBeGreaterThan(0.999);
  });

  it('keeps the nearest-open outlet below the build-up IQ floor', () => {
    const s = outletScene();
    const i = intentOf(cpu(s, { keeperSkill: 1, buildUpIQ: 0.2 }), 1);
    expect(i.action).toBe('pass');
    expect(align(i.move, toward(byId(s, 1).position, byId(s, 5).position))).toBeGreaterThan(0.999);
  });

  it('rejects an outlet whose lane an opponent can step into', () => {
    const s = outletScene();
    place(s, 8, 45, 250); // on the line from the keeper to 3, far from 3 itself
    expect(intentOf(cpu(s, { keeperSkill: 1 }), 1).action).toBe('shootOrCheck');
  });

  it('clears wide and long to the board away from pressure when no outlet is clear', () => {
    const s = fixtureMatch(PRESS);
    carry(s, 1);
    place(s, 7, 110, 270); // pressing, inside the 90 hold radius
    place(s, 8, 300, 170);
    place(s, 9, 300, 370);
    place(s, 10, 420, 270);
    const i = intentOf(cpu(s, { keeperSkill: 1 }), 1);
    expect(i.action).toBe('shootOrCheck');
    // Nearest threat level with the keeper: take the lower board, 420 upfield. Outfielders are
    // marked by 8-10 and 5 is 70 from 7, so no outlet is clear on arrival.
    expect(align(i.move, toward(byId(s, 1).position, { x: 36 + 420, y: COURT.height - 40 }))).toBeGreaterThan(0.999);
  });

  /** Every outfielder is marked, but the nearest opponent is far from the keeper (164 away). */
  const markedScene = (): MatchState => {
    const s = fixtureMatch(PRESS);
    carry(s, 1);
    place(s, 7, 200, 270);
    place(s, 8, 300, 170);
    place(s, 9, 300, 370);
    place(s, 10, 420, 270);
    place(s, 5, 205, 300);
    return s;
  };
  const AI_TEAM: CpuOptions = { controlHome: true };

  it('waits briefly for an outlet while nobody is clear and nothing is near (AI team only)', () => {
    const s = markedScene();
    s.tick = 0; // inside the patience window
    const i = intentOf(cpu(s, { keeperSkill: 1 }, AI_TEAM), 1);
    expect(i.action).toBeUndefined();
    expect(len(i.move)).toBe(0);
  });

  it('stops waiting once the patience window closes: it clears instead of holding on', () => {
    const s = markedScene();
    s.tick = 100; // 100 % 120 >= 80
    expect(intentOf(cpu(s, { keeperSkill: 1 }, AI_TEAM), 1).action).toBe('shootOrCheck');
  });

  it('a keeper on a team with a human seat never waits', () => {
    const s = markedScene();
    s.tick = 0;
    expect(intentOf(cpu(s, { keeperSkill: 1 }), 1).action).toBe('shootOrCheck');
  });

  it('every level releases the ball: a keeper never waits more than the patience window', () => {
    for (const level of ['rookie', 'amateur', 'pro', 'allstar', 'legend'] as const) {
      const profile = DIFFICULTY_PROFILES[level];
      for (let start = 0; start < 120; start += 1) {
        // A hold that starts at any phase of the window, decided at the level's own cadence.
        const s = markedScene();
        let released = -1;
        for (let t = 0; t < 200; t += 1) {
          s.tick = start + t;
          const i = intentOf(buildCpuIntents(s, { profiles: { home: profile, away: profile }, controlHome: true }), 1);
          if (i.action) {
            released = t;
            break;
          }
        }
        expect(released, `${level}, hold starting at tick ${start}`).toBeGreaterThanOrEqual(0);
        expect(released, `${level}, hold starting at tick ${start}`).toBeLessThan(120);
      }
    }
  });

  it('a better keeper picks the best outlet more often; every keeper still passes', () => {
    const s = fixtureMatch(PRESS);
    carry(s, 1);
    const choices = (k: number) => overTicks(s, 600, () => JSON.stringify(intentOf(cpu(s, { keeperSkill: k }), 1).move));
    const distinct = (xs: readonly string[]) => [...new Set(xs)];
    const act = (k: number) => overTicks(s, 60, () => intentOf(cpu(s, { keeperSkill: k }), 1).action);
    for (const k of [0, 0.5, 1]) expect(act(k).every((a) => a === 'pass')).toBe(true);
    expect(distinct(choices(1))).toHaveLength(1);
    expect(distinct(choices(0))).toHaveLength(1);
    expect(distinct(choices(1))[0]).not.toBe(distinct(choices(0))[0]);
    const best = distinct(choices(1))[0]!;
    const share = (k: number) => mean(choices(k).map((c) => (c === best ? 1 : 0)));
    expect(share(0.5)).toBeGreaterThan(0.4);
    expect(share(0.5)).toBeLessThan(0.6);
  });

  it('a higher build-up IQ demands more space at arrival', () => {
    // Best outlets are projected roughly 65-85 clear: enough for a loose gate, not for 120.
    const s = fixtureMatch(PRESS);
    carry(s, 1);
    place(s, 7, 220, 220);
    place(s, 3, 150, 100);
    expect(intentOf(cpu(s, { keeperSkill: 1, buildUpIQ: 0.3 }), 1).action).toBe('pass');
    expect(intentOf(cpu(s, { keeperSkill: 1, buildUpIQ: 1 }), 1).action).not.toBe('pass');
  });
});

describe('buildCpuIntents — keeper release (pass close, clear when swarmed, never hold on)', () => {
  const keeperScene = (): MatchState => {
    const s = fixtureMatch(PRESS);
    carry(s, 1);
    // Nobody presses the keeper: the opposing outfield stays upfield.
    place(s, 7, 560, 270);
    place(s, 8, 600, 100);
    place(s, 9, 600, 440);
    place(s, 10, 700, 270);
    return s;
  };
  const AI_TEAM: CpuOptions = { controlHome: true };
  const target = (s: MatchState, id: number): Vec => toward(byId(s, 1).position, byId(s, id).position);

  it('passes to a close open teammate rather than a far one', () => {
    const s = keeperScene();
    place(s, 5, 150, 270); // close and open
    place(s, 2, 330, 270); // farther, also open
    place(s, 3, 300, 100);
    place(s, 4, 300, 440);
    for (const level of [0.2, 0.4, 1] as const) {
      const i = intentOf(cpu(s, { keeperSkill: 1, buildUpIQ: level }, AI_TEAM), 1);
      expect(i.action, `buildUpIQ ${level}`).toBe('pass');
      expect(align(i.move, target(s, 5)), `buildUpIQ ${level}`).toBeGreaterThan(0.999);
    }
  });

  /** Teammates 2-5 are stunned, so nobody can receive: the keeper has no outlet. */
  const noOutlets = (s: MatchState): void => {
    for (const id of [2, 3, 4, 5]) byId(s, id).recoveryTicks = 60;
  };

  it('does not pass into a press: a teammate an opponent is about to reach is skipped', () => {
    const s = keeperScene();
    place(s, 5, 150, 270); // close, but 7 is on top of it
    place(s, 7, 175, 270);
    place(s, 2, 150, 40); // farther and clear
    place(s, 3, 300, 500);
    place(s, 4, 330, 470);
    const i = intentOf(cpu(s, { keeperSkill: 1 }, AI_TEAM), 1);
    expect(i.action).toBe('pass');
    expect(align(i.move, target(s, 5))).toBeLessThan(0.9);
  });

  it('clears when swarmed and nobody can receive, to the side that keeps off the opponents', () => {
    const s = keeperScene();
    noOutlets(s);
    place(s, 7, 90, 330); // swarming, nearest, below the keeper
    place(s, 8, 250, 155); // sits on the line to the upper board
    // The old "away from the nearest opponent" rule goes up; the lower board is the clear one.
    const i = intentOf(cpu(s, { keeperSkill: 1 }, AI_TEAM), 1);
    expect(i.action).toBe('shootOrCheck');
    expect(i.move.x).toBeGreaterThan(0.5);
    expect(i.move.y).toBeGreaterThan(0);
  });

  it('clears toward the board away from the nearest opponent when both sides are equally open', () => {
    for (const oy of [200, 340]) {
      const s = keeperScene();
      noOutlets(s);
      place(s, 7, 90, oy); // swarming from one side
      place(s, 8, 100, 270 + (270 - oy)); // and the mirror image on the other
      const i = intentOf(cpu(s, { keeperSkill: 1 }, AI_TEAM), 1);
      expect(i.action, `nearest opponent at y=${oy}`).toBe('shootOrCheck');
      // Equal room: away from the nearest (7, at y = oy).
      expect(Math.sign(i.move.y)).toBe(oy < 270 ? 1 : -1);
    }
  });

  it('still passes when swarmed if a receiver is clearly open', () => {
    const s = keeperScene();
    place(s, 7, 100, 250); // swarming
    place(s, 5, 150, 480); // far from everyone: 200+ clear on arrival
    place(s, 2, 400, 270);
    place(s, 3, 300, 100);
    place(s, 4, 330, 120);
    const i = intentOf(cpu(s, { keeperSkill: 1 }, AI_TEAM), 1);
    expect(i.action).toBe('pass');
  });

  it('is mirror-exact: the away keeper makes the mirrored decision', () => {
    const s = keeperScene();
    place(s, 7, 100, 250);
    place(s, 5, 150, 480);
    const mine = intentOf(cpu(s, { keeperSkill: 1 }, AI_TEAM), 1);
    const theirs = intentOf(cpu(mirrorMatch(s), { keeperSkill: 1 }, AI_TEAM), 6);
    expect(theirs).toEqual(mirrorIntents(new Map([[1, mine]])).get(6));
  });
});

describe('AI keeper hold limit (full simulation)', () => {
  /** Longest run of consecutive ticks a keeper carried the ball, and how many runs reached `limit`. */
  const holds = (mode: 'spectate' | 'solo', level: 'rookie' | 'amateur' | 'pro' | 'allstar' | 'legend', seed: number) => {
    const s = createMatch(PRESETS[seed % 2]!, { difficulty: { home: level, away: level }, seed });
    const run = { home: 0, away: 0 };
    let longest = 0;
    let humanTimeouts = 0;
    for (let t = 0; t < 4000 && s.phase !== 'finished'; t += 1) {
      const intents = buildCpuIntents(s, mode === 'spectate' ? { controlHome: true } : {});
      const human = mode === 'spectate' ? (intents.get(s.controlledId.home ?? -1) ?? { move: { x: 0, y: 0 } }) : { move: { x: 0, y: 0 } };
      stepMatch(s, human, intents);
      const carrier = s.athletes.find((a) => a.id === s.ball.carrierId);
      for (const team of ['home', 'away'] as const) {
        const holding = carrier?.role === 'keeper' && carrier.team === team;
        if (holding) {
          run[team] += 1;
          longest = Math.max(longest, run[team]);
        } else {
          if (run[team] >= TUNING.keeperHoldTicks) humanTimeouts += 1;
          run[team] = 0;
        }
      }
    }
    return { longest, humanTimeouts };
  };

  it('never holds the ball near the keeper hold limit, at any level, in AI-vs-AI or with an idle human seat', { timeout: 120_000 }, () => {
    for (const mode of ['spectate', 'solo'] as const) {
      for (const level of ['rookie', 'amateur', 'pro', 'allstar', 'legend'] as const) {
        for (const seed of [3, 4, 5]) {
          const r = holds(mode, level, seed);
          expect(r.humanTimeouts, `${mode} ${level} s${seed}`).toBe(0);
          // Margin: well under half the limit (the patience window is 80 ticks plus one decision).
          expect(r.longest, `${mode} ${level} s${seed}`).toBeLessThan(TUNING.keeperHoldTicks / 2);
        }
      }
    }
  });

  it('after a human keeper runs out its hold, the AI keeper releases the ball at once instead of waiting', () => {
    for (const level of ['rookie', 'pro', 'legend'] as const) {
      const s = createMatch(PRESETS[0]!, { difficulty: { home: level, away: level }, seed: 9 });
      // The human is idle on the keeper, and the opponents stay out of reach, so the hold runs to the limit.
      s.controlledId.home = 1;
      s.ball.carrierId = 1;
      s.ball.position = { ...byId(s, 1).position };
      byId(s, 1).holdTicks = TUNING.keeperHoldTicks;
      for (const id of [2, 3, 4, 5]) byId(s, id).recoveryTicks = 900; // nobody to pass to
      let held = 0;
      for (let t = 0; t < 600 && s.ball.carrierId === 1; t += 1) {
        const intents = new Map(buildCpuIntents(s, {}));
        for (const a of s.athletes) if (a.team === 'away') intents.set(a.id, { move: { x: 0, y: 0 } });
        stepMatch(s, { move: { x: 0, y: 0 } }, intents);
        if (s.ball.carrierId === 1) held += 1;
      }
      expect(held, level).toBeGreaterThanOrEqual(TUNING.keeperHoldTicks - 1);
      // The limit ends the human's hold; the AI plan then lets go within a decision (reactionTicks <= 10).
      expect(held, level).toBeLessThanOrEqual(TUNING.keeperHoldTicks + 12);
    }
  });
});

describe('buildCpuIntents — first touch in the own half', () => {
  /** Home 5 just collected a pass at (180,270) with away 7 closing at 60; 3 is free wide. */
  const firstTouch = (grace: number): MatchState => {
    const s = fixtureMatch(PRESS);
    s.controlledId.home = 4;
    carry(s, 5);
    byId(s, 5).graceTicks = grace;
    place(s, 7, 240, 270);
    place(s, 3, 150, 60);
    return s;
  };

  it('a protected receiver under pressure moves the ball on first time', () => {
    const s = firstTouch(15);
    const i = intentOf(cpu(s, { passWillingness: 0 }), 5);
    expect(i.action).toBe('pass');
    expect(align(i.move, toward(byId(s, 5).position, byId(s, 3).position))).toBeGreaterThan(0.999);
  });

  it('plays on as normal without grace or below the build-up IQ floor', () => {
    expect(intentOf(cpu(firstTouch(0), { passWillingness: 0 }), 5).action).toBeUndefined();
    expect(intentOf(cpu(firstTouch(15), { passWillingness: 0, buildUpIQ: 0.2 }), 5).action).toBeUndefined();
  });

  it('plays on rather than clearing from its own box when nobody is clear', () => {
    // An outfield clearance from the own box mostly hands the ball over, so the receiver keeps it.
    const s = fixtureMatch(PRESS);
    s.controlledId.home = 4;
    place(s, 5, 100, 270);
    carry(s, 5);
    byId(s, 5).graceTicks = 10;
    place(s, 7, 150, 270);
    place(s, 8, 300, 170);
    place(s, 9, 300, 370);
    place(s, 10, 420, 270);
    expect(intentOf(cpu(s, { passWillingness: 0 }), 5).action).toBeUndefined();
  });
});

describe('buildCpuIntents — shot-side variety', () => {
  const sides = (attackVariety: number, keeper: Vec, keeperVy = 0) => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 150, 250);
    carry(s, 7);
    place(s, 1, keeper.x, keeper.y);
    byId(s, 1).velocity = { x: 0, y: keeperVy };
    return new Set(
      overTicks(s, 120, () => crossingY({ x: 150, y: 250 }, intentOf(cpu(s, { attackVariety }), 7).move, 0) > 270),
    );
  };

  it('picks either post against a centered keeper', () => {
    expect(sides(1, { x: 36, y: 270 }).size).toBe(2);
    expect(sides(0.2, { x: 36, y: 270 }).size).toBe(1);
  });

  it('shoots away from where the keeper is moving at high variety', () => {
    // Keeper high (255) but moving down: the plain rule shoots low, a high-variety shooter high.
    expect([...sides(0.6, { x: 36, y: 255 }, 2)]).toEqual([true]);
    expect([...sides(1, { x: 36, y: 255 }, 2)]).toEqual([false]);
  });
});

describe('buildCpuIntents — chasing a loose ball', () => {
  it('runs to where a rolling ball can be met, allowing for friction', () => {
    const s = fixtureMatch(PRESS);
    s.controlledId.home = 4;
    s.ball.position = { x: 200, y: 100 };
    s.ball.velocity = { x: 6, y: 0 }; // slows to a stop near x = 500
    // Home 3 at (300,150) is the nearest home AI; it can meet the ball near (296,100), almost
    // straight ahead, where a constant-velocity lead would send it to about x = 410.
    const m = intentOf(cpu(s), 3).move;
    expect(m.y / len(m)).toBeLessThan(-0.95);
  });
});

describe('buildCpuIntents — carrying', () => {
  const shooters: { team: Team; id: number; at: Vec }[] = [
    { team: 'away', id: 7, at: { x: 150, y: 240 } },
    { team: 'home', id: 2, at: { x: COURT.width - 150, y: 240 } },
  ];

  for (const { team, id, at } of shooters) {
    const goalX = GOAL_LINE_X[team];

    it(`${team} carrier shoots on target from close range (toward x=${goalX})`, () => {
      const s = fixtureMatch(PRESS);
      if (team === 'home') s.controlledId.home = 4;
      place(s, id, at.x, at.y);
      carry(s, id);
      const i = intentOf(cpu(s), id);
      expect(i.action).toBe('shootOrCheck');
      const y = crossingY(at, i.move, goalX);
      expect(y).toBeGreaterThan(GOAL_TOP);
      expect(y).toBeLessThan(GOAL_BOTTOM);
    });

    it(`${team} carrier advances toward x=${goalX} from out of range without shooting`, () => {
      const s = fixtureMatch(PRESS);
      if (team === 'home') s.controlledId.home = 4;
      place(s, id, COURT.width - at.x, at.y);
      carry(s, id);
      const i = intentOf(cpu(s, { passWillingness: 0 }), id);
      expect(i.action).toBeUndefined();
      expect(Math.sign(i.move.x)).toBe(team === 'home' ? 1 : -1);
    });
  }

  it('aims away from the keeper', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 160, 270);
    carry(s, 7);
    place(s, 1, 30, 230);
    expect(crossingY({ x: 160, y: 270 }, intentOf(cpu(s), 7).move, 0)).toBeGreaterThan(270);
  });

  it('takes a long shot only once a defender closes in', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 250, 150); // 277 from goal: inside shotRange 280, outside close range
    carry(s, 7);
    expect(intentOf(cpu(s, { passWillingness: 0 }), 7).action).toBeUndefined();
    place(s, 2, 200, 160); // closing in ahead
    expect(intentOf(cpu(s, { passWillingness: 0 }), 7).action).toBe('shootOrCheck');
  });

  it('passes out of pressure to an open teammate ahead, aiming at it', () => {
    const i = intentOf(cpu(pressuredCarrier()), 7);
    expect(i.action).toBe('pass');
    expect(align(i.move, toward({ x: 560, y: 270 }, { x: 430, y: 150 }))).toBeGreaterThan(0.999);
  });

  it('counts a defender closing from behind as pressure', () => {
    const s = pressuredCarrier();
    place(s, 2, 595, 280); // behind the away carrier, which attacks toward x = 0
    // Pressure means a pass on every decision at full willingness (proactive passes are rarer).
    expect(mean(overTicks(s, 200, () => (intentOf(cpu(s), 7).action === 'pass' ? 1 : 0)))).toBe(1);
  });

  it('does not pass through a blocked lane', () => {
    const s = pressuredCarrier();
    place(s, 3, 495, 210); // stands on the line from 7 to 8
    expect(intentOf(cpu(s), 7).action).toBeUndefined();
  });

  it('under pressure may pass back to an open teammate', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 560, 270);
    carry(s, 7);
    place(s, 2, 540, 285); // pressing
    place(s, 8, 610, 150); // open, 50 deeper than the carrier
    place(s, 9, 900, 500); // out of range
    const i = intentOf(cpu(s), 7);
    expect(i.action).toBe('pass');
    expect(align(i.move, toward({ x: 560, y: 270 }, { x: 610, y: 150 }))).toBeGreaterThan(0.999);
  });

  it('teammates of the carrier spread into support lanes ahead', () => {
    const s = fixtureMatch(COMPACT);
    place(s, 7, 600, 270);
    carry(s, 7);
    settle(s, 240);
    const support = [8, 9].map((id) => byId(s, id));
    for (const a of support) expect(a.position.x).toBeLessThan(600);
    expect(Math.abs(support[0]!.position.y - support[1]!.position.y)).toBeGreaterThan(120);
  });
});

describe('buildCpuIntents — AiProfile effects', () => {
  /** Away carrier 7 at close range, inside every level's shooting range. */
  const shooter = (): MatchState => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 150, 250);
    carry(s, 7);
    return s;
  };

  it('speedScale sets the move length', () => {
    const s = fixtureMatch(PRESS);
    for (const k of [0.5, 0.8, 1]) expect(len(intentOf(cpu(s, { speedScale: k }), 7).move)).toBeCloseTo(k, 9);
  });

  it('shotRange decides when a carrier shoots', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 300, 270); // 300 from the goal center
    carry(s, 7);
    place(s, 2, 250, 270); // a defender closing in makes the long shot worth taking
    expect(intentOf(cpu(s, { shotRange: 320, passWillingness: 0 }), 7).action).toBe('shootOrCheck');
    expect(intentOf(cpu(s, { shotRange: 280, passWillingness: 0 }), 7).action).toBeUndefined();
  });

  it('aimErrorRad bounds and scales the shot aim error', () => {
    const s = shooter();
    const deviation = (e: number) =>
      overTicks(s, 200, () => angle(intentOf(cpu(s, { aimErrorRad: e }), 7).move, intentOf(cpu(s), 7).move));
    expect(Math.max(...deviation(0))).toBeLessThan(1e-6);
    const small = deviation(0.05);
    const big = deviation(0.3);
    expect(Math.max(...big)).toBeLessThanOrEqual(0.3 + 1e-9);
    expect(mean(big)).toBeGreaterThan(0.1);
    expect(mean(big)).toBeGreaterThan(mean(small));
  });

  it('reactionTicks spaces decisions one window apart', () => {
    const s = shooter();
    for (const r of [1, 8, 20]) {
      const shotTicks = overTicks(s, 120, (t) => (intentOf(cpu(s, { reactionTicks: r }), 7).action ? t : -1)).filter(
        (t) => t >= 0,
      );
      expect(shotTicks.length).toBe(120 / r);
      for (let i = 1; i < shotTicks.length; i += 1) expect(shotTicks[i]! - shotTicks[i - 1]!).toBe(r);
    }
  });

  it('reactionTicks delays perception of a moving ball', () => {
    const s = fixtureMatch(PRESS);
    s.ball.velocity = { x: 0, y: 6 };
    const quick = intentOf(cpu(s, { reactionTicks: 1 }), 7).move;
    const slow = intentOf(cpu(s, { reactionTicks: 24 }), 7).move;
    expect(quick.y / len(quick)).toBeGreaterThan(slow.y / len(slow));
  });

  it('reactionTicks makes checks on a moving carrier miss their moment', () => {
    const s = homeDefending(PRESS);
    place(s, 3, 315, 260); // 15 from the carrier
    byId(s, 7).velocity = { x: -2.8, y: 0 }; // running at the home goal
    expect(intentOf(cpu(s, { reactionTicks: 1 }), 3).action).toBe('shootOrCheck');
    expect(intentOf(cpu(s, { reactionTicks: 24 }), 3).action).toBeUndefined();
  });

  it('checkCadenceTicks limits check requests while still closing in', () => {
    const s = homeDefending(PRESS);
    place(s, 3, 315, 260);
    for (const cadence of [3, 6]) {
      const checks = overTicks(s, 60, () => {
        const i = intentOf(cpu(s, { checkCadenceTicks: cadence }), 3);
        expect(len(i.move)).toBeGreaterThan(0.99);
        return i.action === 'shootOrCheck' ? 1 : 0;
      });
      expect(checks.reduce((n: number, c) => n + c, 0)).toBe(60 / cadence);
    }
  });

  it('mistakeRate idles whole decisions at roughly that rate', () => {
    const s = homeDefending(PRESS);
    place(s, 3, 315, 260); // pursuer in check reach
    const idle = (rate: number) =>
      mean(
        overTicks(s, 2400, () => {
          const i = intentOf(cpu(s, { mistakeRate: rate }), 3);
          if (len(i.move) === 0) {
            expect(i.action).toBeUndefined();
            return 1;
          }
          return 0;
        }),
      );
    expect(idle(0)).toBe(0);
    expect(idle(0.2)).toBeGreaterThan(0.15);
    expect(idle(0.2)).toBeLessThan(0.25);
    expect(idle(1)).toBe(1);
  });

  it('pressAggression adds a covering defender and raises the block', () => {
    const covered = (agg: number) => {
      const s = settle(awayDefending(PRESS), 240, both(sharp({ pressAggression: agg })));
      const carrier = byId(s, 2).position;
      const close = [8, 9, 10].filter((id) => dist(byId(s, id).position, carrier) < 70);
      return { close, anchorDepth: COURT.width - byId(s, 10).position.x };
    };
    const low = covered(0);
    const high = covered(1);
    expect(low.close).toEqual([]);
    expect(high.close).toEqual([8]);
    expect(high.anchorDepth).toBeGreaterThan(low.anchorDepth);
  });

  it('passWillingness sets how often a pressured carrier passes', () => {
    const s = pressuredCarrier();
    const rate = (w: number) =>
      mean(overTicks(s, 600, () => (intentOf(cpu(s, { passWillingness: w }), 7).action === 'pass' ? 1 : 0)));
    expect(rate(0)).toBe(0);
    expect(rate(1)).toBe(1);
    expect(rate(0.5)).toBeGreaterThan(0.4);
    expect(rate(0.5)).toBeLessThan(0.6);
  });

  it('passWillingness also drives occasional forward passes without pressure', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 700, 270);
    carry(s, 7);
    place(s, 8, 520, 150); // open, 180 units more advanced
    const passes = (w: number) =>
      mean(overTicks(s, 600, () => (intentOf(cpu(s, { passWillingness: w }), 7).action === 'pass' ? 1 : 0)));
    expect(passes(0)).toBe(0);
    expect(passes(1)).toBeGreaterThan(0.2);
    expect(passes(1)).toBeLessThan(0.5);
  });

  it('keeperSkill reads a shot line', () => {
    const s = fixtureMatch(PRESS);
    place(s, 1, 30, 270);
    s.ball.position = { x: 300, y: 270 };
    const still = structuredClone(s);
    s.ball.velocity = { x: -14, y: 2.5 }; // crosses the goal line low, near y = 324
    expect(intentOf(cpu(s, { keeperSkill: 1 }), 1).move.y).toBeGreaterThan(0.5);
    // An unskilled keeper ignores the shot's line (tiny difference = perception lag only).
    expect(intentOf(cpu(s, { keeperSkill: 0 }), 1).move.y).toBeCloseTo(intentOf(cpu(still, { keeperSkill: 0 }), 1).move.y, 1);
  });

  it('keeperSkill widens the rush radius', () => {
    const s = fixtureMatch(PRESS);
    s.ball.position = { x: 110, y: 270 }; // 74 from the keeper
    expect(intentOf(cpu(s, { keeperSkill: 1 }), 1).move.x).toBeGreaterThan(0.9);
    expect(intentOf(cpu(s, { keeperSkill: 0 }), 1).move.x).toBeLessThanOrEqual(0);
  });

  it('keeperSkill sharpens clearances', () => {
    const s = fixtureMatch(PRESS);
    carry(s, 1);
    place(s, 7, 110, 270); // presses the keeper and covers both outlets' lanes
    const deviation = (k: number) =>
      mean(overTicks(s, 200, () => angle(intentOf(cpu(s, { keeperSkill: k }), 1).move, intentOf(cpu(s), 1).move)));
    expect(deviation(1)).toBeLessThan(1e-6);
    expect(deviation(0)).toBeGreaterThan(0.1);
  });

  it('sprintUse sets how often chasers sprint, within stamina', () => {
    const s = fixtureMatch(PRESS);
    const rate = (u: number, stamina = 1) => {
      byId(s, 7).stamina = stamina;
      return mean(overTicks(s, 600, () => (intentOf(cpu(s, { sprintUse: u }), 7).sprint ? 1 : 0)));
    };
    expect(rate(0)).toBe(0);
    expect(rate(1)).toBe(1);
    expect(rate(0.5)).toBeGreaterThan(0.4);
    expect(rate(0.5)).toBeLessThan(0.6);
    expect(rate(1, 0.1)).toBe(0);
    // Off-ball shape movers never sprint.
    expect(intentOf(cpu(s, { sprintUse: 1 }), 10).sprint).toBeUndefined();
  });

  it('stronger levels shoot sooner, more often and more accurately', () => {
    const s = shooter();
    const stats = DIFFICULTIES.map((d) => {
      const opts = both(DIFFICULTY_PROFILES[d]);
      const shots = overTicks(s, 240, () => intentOf(buildCpuIntents(s, opts), 7)).filter(
        (i) => i.action === 'shootOrCheck',
      );
      const ideal = intentOf(cpu(s), 7).move;
      return { count: shots.length, error: mean(shots.map((i) => angle(i.move, ideal))) };
    });
    for (let i = 1; i < stats.length; i += 1) {
      expect(stats[i]!.count).toBeGreaterThanOrEqual(stats[i - 1]!.count);
      // Adjacent tuned levels differ by ~0.016 rad of max error, inside the sampling noise of
      // this 240-tick window, so allow a small tolerance; the ends must still be clearly apart.
      expect(stats[i]!.error).toBeLessThanOrEqual(stats[i - 1]!.error + 0.005);
    }
    expect(stats.at(-1)!.count).toBeGreaterThan(stats[0]!.count);
    expect(stats.at(-1)!.error).toBeLessThan(stats[0]!.error);
  });
});

describe('buildCpuIntents — time-to-check alarm', () => {
  /** Away 7 carries in its own half; 9 is a clear lateral outlet; the rest are out of the way. */
  const scene = (presserX: number): MatchState => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 700, 270);
    carry(s, 7);
    place(s, 8, 930, 40);
    place(s, 10, 930, 500);
    place(s, 9, 700, 430);
    place(s, 1, 30, 270);
    place(s, 2, presserX, 270);
    byId(s, 2).velocity = { x: 3, y: 0 }; // closing on the carrier
    return s;
  };

  it('passes laterally to a clear teammate while the presser is still about 90 away and closing', () => {
    const s = scene(610);
    const i = intentOf(cpu(s), 7);
    expect(i.action).toBe('pass');
    expect(align(i.move, toward(byId(s, 7).position, byId(s, 9).position))).toBeGreaterThan(0.999);
  });

  it('does not react to a presser that is far away, or one that is not closing', () => {
    expect(intentOf(cpu(scene(500)), 7).action).toBeUndefined();
    const s = scene(610);
    byId(s, 2).velocity = { x: -3, y: 0 };
    expect(intentOf(cpu(s), 7).action).toBeUndefined();
  });

  it('is off below the build-up IQ floor', () => {
    expect(intentOf(cpu(scene(610), { buildUpIQ: 0.2 }), 7).action).toBeUndefined();
  });
});

describe('buildCpuIntents — goal-side cover', () => {
  it('the deepest outfielder drops goal-side of an own-third carrier, toward the middle', () => {
    const s = fixtureMatch(PRESS);
    place(s, 2, 250, 150);
    carry(s, 2);
    settle(s, 240);
    // Depth 250 - 70 = 180, halfway between the carrier's height (150) and the center (270).
    expect(dist(byId(s, 5).position, { x: 180, y: 210 })).toBeLessThan(10);
  });

  it('keeps the old deep shape below the build-up IQ floor', () => {
    const s = fixtureMatch(PRESS);
    place(s, 2, 250, 150);
    carry(s, 2);
    settle(s, 240, both(sharp({ buildUpIQ: 0.2 }), { controlHome: true }));
    expect(byId(s, 5).position.x).toBeLessThan(120);
  });
});

describe('buildCpuIntents — attack lanes', () => {
  /** Away carrier 7 in the middle of the pitch; four home outfielders goal-side: no numbers. */
  const lanes = (attackVariety: number, home = true) => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 800, 270);
    carry(s, 7);
    if (!home) for (const id of [2, 3, 4, 5]) place(s, id, 900, 100 + id * 60);
    return new Set(
      Array.from({ length: 30 }, (_, w) => {
        s.tick = w * 100;
        return Math.sign(Math.round(intentOf(cpu(s, { attackVariety, passWillingness: 0 }), 7).move.y * 1000));
      }),
    );
  };

  it('with attackVariety a carrier without the numbers builds through wings and the center', () => {
    expect(lanes(1)).toEqual(new Set([-1, 0, 1]));
  });

  it('below the variety floor it runs straight at goal', () => {
    expect([...lanes(0.2)]).toEqual([0]);
  });

  it('with level numbers it breaks directly more often than when outnumbered', () => {
    const straightShare = (outnumbered: boolean) => {
      const s = fixtureMatch(PRESS);
      place(s, 7, 800, 270); // 4 v 4: level numbers
      carry(s, 7);
      if (outnumbered) place(s, 10, 940, 270); // one teammate behind the ball: 3 v 4
      return mean(
        Array.from({ length: 80 }, (_, w) => {
          s.tick = w * 100;
          return intentOf(cpu(s, { attackVariety: 1, passWillingness: 0 }), 7).move.y === 0 ? 1 : 0;
        }),
      );
    };
    expect(straightShare(false)).toBeGreaterThan(straightShare(true) + 0.2);
  });

  it('with the numbers it breaks directly whatever the variety', () => {
    expect([...lanes(1, false)]).toEqual([0]);
  });

  it('a carrier already out wide keeps its wing', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 800, 90);
    carry(s, 7);
    place(s, 10, 940, 270); // one teammate behind the ball, so the carrier is outnumbered
    const ys = Array.from({ length: 30 }, (_, w) => {
      s.tick = w * 100;
      return intentOf(cpu(s, { attackVariety: 1, passWillingness: 0 }), 7).move.y;
    });
    const upCount = ys.filter((y) => y > 0.2).length; // drifting back toward the middle
    expect(upCount).toBeLessThan(ys.length * 0.35);
  });

  it('cuts inside toward the middle once wide in the final third', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 250, 60); // depth 710, wide
    carry(s, 7);
    place(s, 1, 30, 270);
    const m = intentOf(cpu(s, { passWillingness: 0, shotRange: 100 }), 7).move;
    // The line to the goal center is 0.64 sideways; the cut-inside spot is steeper (0.94).
    expect(m.y).toBeGreaterThan(0.85);
  });
});

describe('buildCpuIntents — wide outlet', () => {
  const rate = (attackVariety: number) => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 800, 270);
    carry(s, 7);
    place(s, 8, 600, 60);
    return mean(overTicks(s, 400, () => (intentOf(cpu(s, { attackVariety }), 7).action === 'pass' ? 1 : 0)));
  };

  it('sends an unpressured ball to a wide, advanced teammate much more often with variety', () => {
    expect(rate(1)).toBeGreaterThan(0.75);
    expect(rate(0.2)).toBeLessThan(rate(1) - 0.3);
  });
});

describe('buildCpuIntents — central runner', () => {
  const settled = (attackVariety: number, carrierY: number) => {
    const s = fixtureMatch(PRESS);
    place(s, 2, 700, carrierY);
    carry(s, 2);
    settle(s, 240, both(sharp({ attackVariety }), { controlHome: true }));
    return byId(s, 3).position;
  };

  it('the most advanced free teammate attacks the central box spot when the ball is wide and deep', () => {
    expect(dist(settled(1, 120), { x: 800, y: 270 })).toBeLessThan(10);
  });

  it('does nothing special for a central ball or below the variety floor', () => {
    expect(dist(settled(1, 260), { x: 800, y: 270 })).toBeGreaterThan(40);
    expect(dist(settled(0.2, 120), { x: 800, y: 270 })).toBeGreaterThan(40);
  });
});

describe('buildCpuIntents — challenging a standing carrier', () => {
  it('a pursuer on top of the carrier keeps steering at it, so it stays facing it', () => {
    const s = homeDefending(PRESS);
    place(s, 3, 331.5, 260); // 1.5 units from the carrier: inside the old 4-unit arrival dead zone
    const m = intentOf(cpu(s), 3).move;
    expect(len(m)).toBeGreaterThan(0.99);
    expect(align(m, toward(byId(s, 3).position, byId(s, 7).position))).toBeGreaterThan(0.99);
  });

  it('a human who stands still keeps the ball for well under the whole match (it used to be ~94%)', { timeout: 60_000 }, () => {
    const IDLE_INTENT = { move: { x: 0, y: 0 } };
    for (const level of ['rookie', 'pro'] as const) {
      let carried = 0;
      let playing = 0;
      for (const seed of [21, 22]) {
        const s = createMatch(PRESETS[seed % 2]!, { difficulty: { home: 'pro', away: level }, seed });
        for (let t = 0; t < 2400 && s.phase !== 'finished'; t += 1) {
          stepMatch(s, IDLE_INTENT, buildCpuIntents(s, { humans: ['home'] }));
          playing += 1;
          if (s.ball.carrierId !== null && s.ball.carrierId === s.controlledId.home) carried += 1;
        }
      }
      expect(carried / playing, level).toBeLessThan(0.8);
    }
  });
});

describe('buildCpuIntents — checks against a protected carrier', () => {
  it('a presser in reach closes in but spends no check request while the carrier is in grace', () => {
    const s = homeDefending(PRESS);
    place(s, 3, 315, 260);
    byId(s, 7).graceTicks = 10;
    const i = intentOf(cpu(s), 3);
    expect(i.action).toBeUndefined();
    expect(len(i.move)).toBeGreaterThan(0.99);
    byId(s, 7).graceTicks = 0;
    expect(intentOf(cpu(s), 3).action).toBe('shootOrCheck');
  });
});

describe('cross-engine determinism', () => {
  it('uses only exactly specified arithmetic (no hypot, trig, pow, exp, log, clocks, Math.random)', () => {
    // IEEE-754 + - * / and Math.sqrt are exact on every engine; the rest are implementation
    // approximated, so clients running the AI in lockstep could drift apart in the last bit.
    const text = aiSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(text).not.toMatch(/Math\.(hypot|sin|cos|tan|atan2?|asin|acos|sinh|cosh|tanh|pow|exp|expm1|log|log1p|log2|log10|cbrt|fround)\b/);
    expect(text).not.toMatch(/\*\*/);
    expect(text).not.toMatch(/Math\.random|Date\.now|new Date|performance\.now/);
  });

  it('is a pure function of the snapshot: repeated calls and a JSON round trip agree exactly', () => {
    const s = homeDefending(COMPACT);
    s.seed = 77;
    s.tick = 1234;
    const run = (st: MatchState) => JSON.stringify([...buildCpuIntents(st, { controlHome: true })]);
    expect(run(s)).toBe(run(s));
    expect(run(JSON.parse(JSON.stringify(s)) as MatchState)).toBe(run(s));
  });
});

describe('buildCpuIntents — two humans (online)', () => {
  // Both teams have a human: home controls 2, away controls 7 (its mirror).
  const withHumans = (s: MatchState): MatchState => {
    s.controlledId = { home: 2, away: 7 };
    return s;
  };
  const online = (s: MatchState, opts: CpuOptions = {}) => buildCpuIntents(s, { humans: ['home', 'away'], ...opts });

  const randomSnapshot = (n: number, rand: () => number): MatchState => {
    const s = withHumans(fixtureMatch(PRESETS[n % 2]!, {
      // Online both teams have a human, so these difficulties must make no difference.
      difficulty: { home: DIFFICULTIES[n % 5]!, away: DIFFICULTIES[Math.floor(rand() * 5)]! },
      seed: n,
    }));
    s.tick = Math.floor(rand() * 5400);
    for (const a of s.athletes) {
      a.position = { x: Math.round(rand() * COURT.width), y: Math.round(rand() * COURT.height) };
      a.velocity = { x: Math.round(rand() * 60 - 30) / 10, y: Math.round(rand() * 60 - 30) / 10 };
      a.stamina = rand();
      a.recoveryTicks = rand() < 0.1 ? 10 : 0;
      a.graceTicks = rand() < 0.2 ? 1 + Math.floor(rand() * 20) : 0;
    }
    const r = rand();
    if (r < 0.4) {
      carry(s, 1 + Math.floor(rand() * 10));
    } else {
      s.ball.position = { x: Math.round(rand() * COURT.width), y: Math.round(rand() * COURT.height) };
      s.ball.velocity = { x: Math.round(rand() * 120 - 60) / 10, y: Math.round(rand() * 120 - 60) / 10 };
      if (r < 0.7) s.ball.intendedReceiverId = 1 + Math.floor(rand() * 10);
    }
    return s;
  };

  it('leaves out both human-controlled athletes and drives the other eight', () => {
    const s = withHumans(fixtureMatch(PRESS));
    const ids = [...online(s).keys()].sort((a, b) => a - b);
    expect(ids).toEqual([1, 3, 4, 5, 6, 8, 9, 10]);
  });

  it('the default (solo play) equals humans: [home]; spectate equals no humans', () => {
    const s = homeDefending(COMPACT);
    expect([...buildCpuIntents(s, { humans: ['home'] })]).toEqual([...buildCpuIntents(s)]);
    expect([...buildCpuIntents(s, { humans: [] })]).toEqual([...buildCpuIntents(s, { controlHome: true })]);
    expect(buildCpuIntents(s, { humans: [] }).size).toBe(10);
  });

  it('a listed team with no controlled athlete is fully AI', () => {
    const s = fixtureMatch(PRESS); // away has controlledId null
    const both = buildCpuIntents(s, { humans: ['home', 'away'] });
    expect(both.size).toBe(9);
    expect(buildCpuIntents(s, { humans: ['home'] }).size).toBe(9);
    expect([...both]).toEqual([...buildCpuIntents(s, { humans: ['home'] })]);
  });

  it('both teams play the teammate level whatever the match difficulties', () => {
    const a = fixtureMatch(PRESS, { difficulty: { home: 'legend', away: 'rookie' }, seed: 5 });
    const b = fixtureMatch(PRESS, { difficulty: { home: 'pro', away: 'pro' }, seed: 5 });
    for (const s of [a, b]) {
      withHumans(s);
      place(s, 7, 330, 260);
      carry(s, 7);
    }
    for (let t = 0; t < 120; t += 1) {
      a.tick = t;
      b.tick = t;
      expect([...online(a)]).toEqual([...online(b)]);
    }
  });

  it('a team without a human still plays its own difficulty', () => {
    const run = (away: 'rookie' | 'legend') => {
      const s = fixtureMatch(PRESS, { difficulty: { home: 'pro', away }, seed: 5 });
      place(s, 8, 600, 200);
      return JSON.stringify([...buildCpuIntents(s, { humans: ['home'] })]);
    };
    expect(run('rookie')).not.toBe(run('legend'));
  });

  it('mirrors exactly: the intents for a mirrored state are the mirrored intents', () => {
    let seed = 2468;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 300; n += 1) {
      const s = randomSnapshot(n, rand);
      const want = mirrorIntents(online(s));
      const got = online(mirrorMatch(s));
      expect([...got.keys()].sort((x, y) => x - y), `case ${n}`).toEqual([...want.keys()].sort((x, y) => x - y));
      for (const [id, w] of want) {
        const g = got.get(id)!;
        expect(g.move.x, `case ${n} #${id} x`).toBeCloseTo(w.move.x, 9);
        expect(g.move.y, `case ${n} #${id} y`).toBeCloseTo(w.move.y, 9);
        expect(g.action, `case ${n} #${id} action`).toBe(w.action);
        expect(g.sprint === true, `case ${n} #${id} sprint`).toBe(w.sprint === true);
      }
    }
  });

  it('AI teammates of an away human do not chase a pass that human is about to receive', () => {
    const s = withHumans(fixtureMatch(PRESS));
    s.ball.position = { x: 700, y: 270 };
    s.ball.velocity = { x: -4, y: 0 };
    s.ball.intendedReceiverId = 7; // the away human
    const m = online(s);
    for (const id of [8, 9, 10]) {
      const a = byId(s, id);
      expect(align(intentOf(m, id).move, toward(a.position, s.ball.position)), `#${id}`).toBeLessThan(0.95);
    }
  });
});

describe('buildCpuIntents — solo and spectate are unchanged from main', () => {
  // Hashes of the full AI intent stream over the first 2400 ticks of seeded matches, recorded
  // from the reference simulation (before the two-human work). The AI is deterministic, so any change to
  // single-player or spectate decisions changes a hash.
  // The spectate hashes and solo/rookie are still the originals. solo/pro and solo/legend were
  // re-recorded deliberately for defensive control changes: with an idle human, control now follows defensive
  // switch targeting and keeper control, and the AI plays around whichever athlete is controlled.
  // solo/pro/11 and solo/legend/11, /12 were re-recorded for the idle-seat rule: the solo human
  // here never presses a key, so after 1.5 s it is an idle seat (no auto-switch, collision tackle).
  // Active play is unchanged (spectate hashes, golden cases and the recorded two-human replay).
  // spectate/pro and spectate/legend were re-recorded for the keeper release rework (pass to a close
  // open teammate, clear when swarmed, bounded patience); rookie and the idle-human solo streams do not
  // reach a keeper decision that differs within these 2400 ticks.
  const GOLDEN: Record<string, string> = {
  'spectate/rookie/11': 'd3f0a478',
  'spectate/rookie/12': '7451e3c1',
  'spectate/pro/11': 'e2111fc3',
  'spectate/pro/12': 'f874a434',
  'spectate/legend/11': 'e8c651c',
  'spectate/legend/12': '928a0dba',
  'solo/rookie/11': '7f829667',
  'solo/rookie/12': 'c95291b7',
  'solo/pro/11': 'e33c0865',
  'solo/pro/12': '9cb984ad',
  'solo/legend/11': 'a2efcb77',
  'solo/legend/12': '908f906e',
  };
  const fnv = (h: number, str: string): number => {
    let x = h;
    for (let i = 0; i < str.length; i += 1) {
      x ^= str.charCodeAt(i);
      x = Math.imul(x, 0x01000193) >>> 0;
    }
    return x;
  };

  it('reproduces the recorded intent streams exactly', { timeout: 60_000 }, () => {
    const got: Record<string, string> = {};
    for (const mode of ['spectate', 'solo'] as const) {
      for (const level of ['rookie', 'pro', 'legend'] as const) {
        for (const seed of [11, 12]) {
          const s = createMatch(PRESETS[seed % 2]!, { difficulty: { home: level, away: level }, seed });
          let h = 0x811c9dc5;
          for (let t = 0; t < 2400 && s.phase !== 'finished'; t += 1) {
            const intents = buildCpuIntents(s, mode === 'spectate' ? { controlHome: true } : {});
            h = fnv(h, JSON.stringify([...intents]));
            const human = mode === 'spectate' ? (intents.get(s.controlledId.home ?? -1) ?? { move: { x: 0, y: 0 } }) : { move: { x: 0, y: 0 } };
            stepMatch(s, human, intents);
          }
          got[`${mode}/${level}/${seed}`] = h.toString(16);
        }
      }
    }
    expect(got).toEqual(GOLDEN);
  });
});

describe('attacking style (internal)', () => {
  const ATK = { home: 'attacking', away: 'attacking' } as const;
  const HOME_ATK = { home: 'attacking' } as const;
  const atkCpu = (s: MatchState, styles: CpuOptions['styles'] = HOME_ATK, over: Partial<AiProfile> = {}) =>
    buildCpuIntents(s, { ...both(sharp(over)), controlHome: true, styles });
  /** Settle the whole team (carrier holds still) with the style on. */
  const settleStyled = (s: MatchState, ticks: number, styles: CpuOptions['styles'] = HOME_ATK): MatchState => {
    const opts: CpuOptions = { ...both(SHARP), controlHome: true, styles };
    for (let t = 0; t < ticks; t += 1) {
      const intents = buildCpuIntents(s, opts);
      for (const a of s.athletes) {
        const i = intents.get(a.id);
        if (!i || a.id === s.ball.carrierId) continue;
        a.position = {
          x: Math.min(COURT.width, Math.max(0, a.position.x + i.move.x * SETTLE_SPEED)),
          y: Math.min(COURT.height, Math.max(0, a.position.y + i.move.y * SETTLE_SPEED)),
        };
      }
      s.tick += 1;
    }
    return s;
  };

  it('standard is the default: an explicit standard style, or none, gives identical intents', () => {
    let seed = 99;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 60; n += 1) {
      const s = fixtureMatch(PRESETS[n % 2]!, { difficulty: { home: DIFFICULTIES[n % 5]!, away: DIFFICULTIES[(n + 2) % 5]! }, seed: n });
      s.tick = Math.floor(rand() * 5000);
      for (const a of s.athletes) {
        a.position = { x: rand() * COURT.width, y: rand() * COURT.height };
        a.velocity = { x: rand() * 4 - 2, y: rand() * 4 - 2 };
      }
      if (rand() < 0.5) carry(s, 1 + Math.floor(rand() * 10));
      for (const opts of [{ controlHome: true }, { humans: ['home'] as const }]) {
        const plain = JSON.stringify([...buildCpuIntents(s, opts)]);
        expect(JSON.stringify([...buildCpuIntents(s, { ...opts, styles: { home: 'standard', away: 'standard' } })])).toBe(plain);
        expect(JSON.stringify([...buildCpuIntents(s, { ...opts, styles: {} })])).toBe(plain);
      }
    }
  });

  it('only changes the team that has the style; the other team decides exactly as before', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 600, 270);
    carry(s, 7);
    const plain = buildCpuIntents(s, { controlHome: true });
    const styled = buildCpuIntents(s, { controlHome: true, styles: { home: 'attacking' } });
    // Away has the ball and is standard in both runs: its intents match for a state where home does not influence them.
    for (const id of [6, 7, 8, 9, 10]) expect(styled.get(id), `#${id}`).toBeDefined();
    expect(JSON.stringify([...styled].filter(([id]) => id >= 6))).toBe(JSON.stringify([...plain].filter(([id]) => id >= 6)));
    expect(JSON.stringify([...styled].filter(([id]) => id <= 5))).not.toBe(JSON.stringify([...plain].filter(([id]) => id <= 5)));
  });

  it('build: wingers hug the touchlines high, the anchor offers an outlet behind the ball', () => {
    const s = fixtureMatch(PRESS);
    place(s, 2, 500, 270);
    carry(s, 2);
    // Opposition out of the way so the phase is plain build-up (no hole, no counter).
    for (const [id, x, y] of [[7, 700, 120], [8, 700, 215], [9, 700, 300], [10, 700, 410]] as const) place(s, id, x, y);
    settleStyled(s, 240);
    const pos = (id: number) => s.athletes.find((a) => a.id === id)!.position;
    expect(pos(3).y).toBeLessThan(90); // top winger on the line
    expect(pos(4).y).toBeGreaterThan(450); // bottom winger on the line
    expect(pos(3).x).toBeGreaterThan(500); // and high: ahead of the ball
    expect(pos(5).x).toBeLessThan(500); // anchor behind the ball: the safe outlet
  });

  it('swarm: with a hole, runners commit to the box, far post and cut-back spot, the anchor follows', () => {
    const s = fixtureMatch(PRESS);
    place(s, 5, 700, 270); // the anchor carries, so the others are the runners
    carry(s, 5);
    for (const [id, x, y] of [[7, 300, 100], [8, 300, 440], [9, 280, 200], [10, 280, 340]] as const) place(s, id, x, y);
    expect(findHole(s, 'home').open).toBe(true);
    settleStyled(s, 300);
    const pos = (id: number) => s.athletes.find((a) => a.id === id)!.position;
    expect(dist(pos(2), { x: 830, y: 270 })).toBeLessThan(12); // striker into the box
    // Ball central: both wingers take far posts either side.
    expect(dist(pos(3), { x: 860, y: 165 })).toBeLessThan(12);
    expect(dist(pos(4), { x: 860, y: 375 })).toBeLessThan(12);
  });

  it('counter-press: athletes near an opposing carrier beyond the pursuer and cover also close it down', () => {
    const s = fixtureMatch(PRESS);
    place(s, 7, 420, 270); // the opposing carrier is in the middle of the pitch
    carry(s, 7);
    place(s, 2, 400, 230); // pursuer (nearest)
    place(s, 3, 380, 330); // cover (second nearest)
    place(s, 4, 330, 150); // third: only the counter-press sends it at the ball
    place(s, 5, 150, 270); // far: holds the line
    const styled = atkCpu(s);
    const a4 = byId(s, 4);
    const toBall = (m: Intent) => align(m.move, toward(a4.position, byId(s, 7).position));
    expect(toBall(intentOf(styled, 4))).toBeGreaterThan(0.9);
    const plain = buildCpuIntents(s, { ...both(SHARP), controlHome: true });
    expect(toBall(intentOf(plain, 4))).toBeLessThan(toBall(intentOf(styled, 4)) - 0.2);
    // The far athlete holds a higher line than the standard shape (its move is at least as far upfield).
    expect(intentOf(styled, 5).move.x).toBeGreaterThanOrEqual(intentOf(plain, 5).move.x - 1e-9);
  });

  it('a pressed carrier with no pass drops back toward its own goal instead of running into the press', () => {
    const s = fixtureMatch(PRESS);
    place(s, 2, 500, 270);
    carry(s, 2);
    place(s, 7, 545, 270); // a defender right ahead
    for (const [id, x, y] of [[3, 60, 40], [4, 60, 500], [5, 40, 270]] as const) place(s, id, x, y); // nobody in reach
    for (const [id, x, y] of [[8, 800, 100], [9, 800, 440], [10, 900, 270]] as const) place(s, id, x, y);
    const i = intentOf(atkCpu(s), 2);
    expect(i.action).toBeUndefined();
    expect(i.move.x).toBeLessThan(-0.3);
  });

  it('a pressed carrier recycles to a safe outlet behind it (the drop-back reset)', () => {
    const s = fixtureMatch(PRESS);
    place(s, 2, 500, 270);
    carry(s, 2);
    place(s, 7, 545, 270);
    place(s, 5, 420, 300); // a clear outlet 80 behind
    for (const [id, x, y] of [[3, 60, 40], [4, 60, 500]] as const) place(s, id, x, y);
    for (const [id, x, y] of [[8, 800, 100], [9, 800, 440], [10, 900, 270]] as const) place(s, id, x, y);
    const passes = mean(overTicks(s, 200, () => (intentOf(atkCpu(s), 2).action === 'pass' ? 1 : 0)));
    expect(passes).toBeGreaterThan(0.6);
    const i = intentOf(atkCpu(s), 2);
    if (i.action === 'pass') expect(align(i.move, toward(byId(s, 2).position, byId(s, 5).position))).toBeGreaterThan(0.99);
  });

  it('plays a one-touch pass straight after a reception when a defender is close', () => {
    const s = fixtureMatch(PRESS);
    place(s, 2, 500, 270);
    carry(s, 2);
    byId(s, 2).graceTicks = 12;
    place(s, 7, 590, 270); // 90 ahead: close, not pressed
    place(s, 4, 560, 460); // a short winger option
    for (const [id, x, y] of [[3, 60, 40], [5, 200, 270]] as const) place(s, id, x, y);
    for (const [id, x, y] of [[8, 800, 100], [9, 800, 440], [10, 900, 270]] as const) place(s, id, x, y);
    const rate = mean(overTicks(s, 200, () => (intentOf(atkCpu(s), 2).action === 'pass' ? 1 : 0)));
    expect(rate).toBeGreaterThan(0.7);
  });

  it('mirrors exactly with the style on both teams', () => {
    let seed = 777;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 120; n += 1) {
      const s = fixtureMatch(PRESETS[n % 2]!, { difficulty: { home: 'pro', away: 'pro' }, seed: n });
      s.tick = Math.floor(rand() * 5000);
      for (const a of s.athletes) {
        a.position = { x: Math.round(rand() * COURT.width), y: Math.round(rand() * COURT.height) };
        a.velocity = { x: Math.round(rand() * 40 - 20) / 10, y: Math.round(rand() * 40 - 20) / 10 };
        a.stamina = rand();
      }
      const r = rand();
      if (r < 0.5) carry(s, 1 + Math.floor(rand() * 10));
      else {
        s.ball.position = { x: Math.round(rand() * COURT.width), y: Math.round(rand() * COURT.height) };
        if (r < 0.7) s.ball.intendedReceiverId = 1 + Math.floor(rand() * 10);
      }
      const opts = { controlHome: true, styles: ATK } as const;
      const want = mirrorIntents(buildCpuIntents(s, opts));
      const got = buildCpuIntents(mirrorMatch(s), opts);
      for (const [id, w] of want) {
        const g = got.get(id)!;
        expect(g.move.x, `case ${n} #${id} x`).toBeCloseTo(w.move.x, 9);
        expect(g.move.y, `case ${n} #${id} y`).toBeCloseTo(w.move.y, 9);
        expect(g.action, `case ${n} #${id} action`).toBe(w.action);
        expect(g.sprint === true, `case ${n} #${id} sprint`).toBe(w.sprint === true);
      }
    }
  });

  it('replays deterministically with the style on, and a JSON round trip resumes identically', { timeout: 60_000 }, () => {
    const play = (resumeAt: number | null) => {
      let s = createMatch(PRESETS[0]!, { difficulty: { home: 'pro', away: 'allstar' }, seed: 41 });
      const hashes: string[] = [];
      for (let t = 1; t <= 1500 && s.phase !== 'finished'; t += 1) {
        const cpu = buildCpuIntents(s, { controlHome: true, styles: ATK });
        stepMatch(s, cpu.get(s.controlledId.home ?? -1) ?? { move: { x: 0, y: 0 } }, cpu);
        if (t === resumeAt) s = JSON.parse(JSON.stringify(s)) as MatchState;
        if (t % 60 === 0) hashes.push(hashMatchState(s));
      }
      return hashes;
    };
    const a = play(null);
    expect(a.length).toBeGreaterThan(20);
    expect(play(null)).toEqual(a);
    expect(play(700)).toEqual(a);
  });

  it('leaves a default match untouched: no style in the state, and explicit standard hashes the same', () => {
    const base = createMatch(PRESETS[0]!, { seed: 5, humans: ['home', 'away'] });
    const explicit = createMatch(PRESETS[0]!, { seed: 5, humans: ['home', 'away'], aiStyle: { home: 'standard', away: 'standard' } });
    expect(JSON.stringify(base)).not.toMatch(/attacking|aiStyle/);
    expect('aiStyle' in explicit).toBe(false);
    expect(hashMatchState(explicit)).toBe(hashMatchState(base));
    // An empty styles option changes nothing.
    const online = JSON.stringify([...buildCpuIntents(base, { humans: ['home', 'away'] })]);
    expect(JSON.stringify([...buildCpuIntents(base, { humans: ['home', 'away'], styles: {} })])).toBe(online);
  });

  it('carries the style in the match state when set, and the AI reads it from there (an explicit option wins)', () => {
    const styled = createMatch(PRESETS[0]!, { seed: 5, aiStyle: { home: 'attacking', away: 'standard' } });
    expect(styled.aiStyle).toEqual({ home: 'attacking', away: 'standard' });
    expect(hashMatchState(styled)).not.toBe(hashMatchState(createMatch(PRESETS[0]!, { seed: 5 })));
    // State style behaves like the option, on a state where it changes the intents.
    let diverged = false;
    const plain = createMatch(PRESETS[0]!, { seed: 5 });
    for (let t = 0; t < 900 && !diverged; t += 1) {
      const viaState = JSON.stringify([...buildCpuIntents(styled, { controlHome: true })]);
      const viaOption = JSON.stringify([...buildCpuIntents(plain, { controlHome: true, styles: { home: 'attacking' } })]);
      expect(viaState).toBe(viaOption);
      diverged = viaState !== JSON.stringify([...buildCpuIntents(plain, { controlHome: true })]);
      const cpu = buildCpuIntents(styled, { controlHome: true });
      const move = cpu.get(styled.controlledId.home ?? -1) ?? { move: { x: 0, y: 0 } };
      stepMatch(styled, move, cpu);
      const cpu2 = buildCpuIntents(plain, { controlHome: true, styles: { home: 'attacking' } });
      stepMatch(plain, cpu2.get(plain.controlledId.home ?? -1) ?? { move: { x: 0, y: 0 } }, cpu2);
    }
    expect(diverged).toBe(true);
    expect(buildCpuIntents(styled, { controlHome: true, styles: { home: 'standard' } }).size).toBeGreaterThan(0);
  });

  it('mirrors the style with the state', () => {
    const s = createMatch(PRESETS[0]!, { seed: 5, aiStyle: { home: 'attacking', away: 'standard' } });
    expect(mirrorMatch(s).aiStyle).toEqual({ home: 'standard', away: 'attacking' });
    expect('aiStyle' in mirrorMatch(createMatch(PRESETS[0]!, { seed: 5 }))).toBe(false);
  });

  it('keeps the style code in ai-style.ts and ai.ts free of engine-approximated math', () => {
    const text = aiSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(text).not.toMatch(/Math\.(hypot|sin|cos|tan|atan2?|asin|acos|pow|exp|log)\b/);
  });
});

describe('buildCpuIntents — robustness', () => {
  it('stays well-formed across seeded random snapshots', () => {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 300; n += 1) {
      const s = fixtureMatch(PRESETS[n % 2]!);
      s.seed = n;
      s.tick = Math.floor(rand() * 5400);
      s.difficulty = {
        home: DIFFICULTIES[Math.floor(rand() * 5)]!,
        away: DIFFICULTIES[Math.floor(rand() * 5)]!,
      };
      for (const a of s.athletes) {
        a.position = { x: rand() * COURT.width, y: rand() * COURT.height };
        a.velocity = { x: rand() * 6 - 3, y: rand() * 6 - 3 };
        a.stamina = rand();
        a.recoveryTicks = rand() < 0.1 ? 10 : 0;
        a.graceTicks = rand() < 0.2 ? 1 + Math.floor(rand() * 20) : 0;
      }
      s.controlledId.home = 2 + Math.floor(rand() * 4);
      const r = rand();
      if (r < 0.4) {
        carry(s, 1 + Math.floor(rand() * 10));
      } else {
        s.ball.position = { x: rand() * COURT.width, y: rand() * COURT.height };
        s.ball.velocity = { x: rand() * 12 - 6, y: rand() * 12 - 6 };
        if (r < 0.7) s.ball.intendedReceiverId = 1 + Math.floor(rand() * 10);
      }
      const controlHome = rand() < 0.5;
      const intents = buildCpuIntents(s, { controlHome });
      expect(intents.has(s.controlledId.home)).toBe(controlHome);
      expect(intents.size).toBe(controlHome ? 10 : 9);
      for (const [, i] of intents) {
        expect(Number.isFinite(i.move.x) && Number.isFinite(i.move.y)).toBe(true);
        expect(len(i.move)).toBeLessThanOrEqual(1 + 1e-9);
      }
    }
  });
});

describe('buildCpuIntents — home/away fairness', () => {
  // mirrorMatch reflects x -> 960 - x and swaps teams and IDs (home i <-> away i+5). With
  // identical profiles on both sides, a fair policy answers a mirrored state with the mirrored
  // intents. The human-controlled exclusion (play mode) is the documented exception, so these
  // run with controlHome.
  const expectMirrored = (s: MatchState, label: string) => {
    const opts = { controlHome: true };
    const want = mirrorIntents(buildCpuIntents(s, opts));
    const got = buildCpuIntents(mirrorMatch(s), opts);
    expect([...got.keys()].sort((x, y) => x - y), label).toEqual([...want.keys()].sort((x, y) => x - y));
    for (const [id, w] of want) {
      const g = got.get(id)!;
      expect(g.move.x, `${label} #${id} move.x`).toBeCloseTo(w.move.x, 9);
      expect(g.move.y, `${label} #${id} move.y`).toBeCloseTo(w.move.y, 9);
      expect(g.action, `${label} #${id} action`).toBe(w.action);
      expect(g.sprint === true, `${label} #${id} sprint`).toBe(w.sprint === true);
    }
  };

  it('mirrors the kickoff exactly for every level and preset', () => {
    for (const preset of PRESETS) {
      for (const d of DIFFICULTIES) {
        const s = fixtureMatch(preset, { difficulty: { home: d, away: d }, seed: 99 });
        for (let t = 0; t < 90; t += 1) {
          s.tick = t;
          expectMirrored(s, `${preset.id} ${d} t${t}`);
        }
      }
    }
  });

  it('mirrors seeded random snapshots exactly, including mixed levels', () => {
    let seed = 4242;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 400; n += 1) {
      const home = DIFFICULTIES[n % DIFFICULTIES.length]!;
      const away = DIFFICULTIES[Math.floor(rand() * DIFFICULTIES.length)]!;
      const s = fixtureMatch(PRESETS[n % 2]!, { difficulty: { home, away }, seed: n });
      s.tick = Math.floor(rand() * 5400);
      for (const a of s.athletes) {
        a.position = { x: Math.round(rand() * COURT.width), y: Math.round(rand() * COURT.height) };
        a.velocity = { x: Math.round(rand() * 60 - 30) / 10, y: Math.round(rand() * 60 - 30) / 10 };
        a.stamina = rand();
        a.recoveryTicks = rand() < 0.1 ? 10 : 0;
        a.graceTicks = rand() < 0.2 ? 1 + Math.floor(rand() * 20) : 0;
      }
      const r = rand();
      if (r < 0.4) {
        carry(s, 1 + Math.floor(rand() * 10));
      } else {
        s.ball.position = { x: Math.round(rand() * COURT.width), y: Math.round(rand() * COURT.height) };
        s.ball.velocity = { x: Math.round(rand() * 120 - 60) / 10, y: Math.round(rand() * 120 - 60) / 10 };
        if (r < 0.7) s.ball.intendedReceiverId = 1 + Math.floor(rand() * 10);
        if (rand() < 0.3) {
          s.ball.pickupBlockedId = 1 + Math.floor(rand() * 10);
          s.ball.pickupBlockedTicks = 10;
        }
      }
      expectMirrored(s, `case ${n} ${home} v ${away}`);
    }
  });

  it('times check requests from the seed, not a fixed athlete-ID phase', () => {
    // Same athlete, same carrier in reach: which ticks it may check on should move with the seed.
    const ticksFor = (seed: number) => {
      const s = homeDefending(PRESS);
      s.seed = seed;
      place(s, 3, 315, 260);
      return overTicks(s, 60, (t) => (intentOf(cpu(s, { checkCadenceTicks: 12 }), 3).action ? t : -1))
        .filter((t) => t >= 0)
        .join(',');
    };
    const phases = new Set([1, 2, 3, 4, 5, 6, 7, 8].map(ticksFor));
    expect(phases.size).toBeGreaterThan(3);
  });
});
