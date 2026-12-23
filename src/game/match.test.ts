import { describe, expect, it } from 'vitest';
import {
  ATHLETE_RADIUS,
  COURT,
  FIRST_TOUCH_GRACE_TICKS,
  GOAL_BOTTOM,
  GOAL_TOP,
  KICKOFF_CONTROLLED_ID,
  KICKOFF_FACING,
  MATCH_TICKS,
  PRESETS,
  SPAWNS,
} from './config';
import { fixtureMatch } from './fixture';
import { buildCpuIntents } from './ai';
import { GOLDEN_TICKS, recordGolden } from '../../analysis/mp/golden';
import { GOLDEN_MAIN } from '../../analysis/mp/golden-main';
import matchSource from './match.ts?raw';
import {
  aiHumans,
  BALL_RADIUS,
  createMatch,
  EVENT_WINDOW_TICKS,
  eventsBetween,
  hashMatchState,
  HITBOX,
  KEEPER_REACH_BONUS,
  passTargetFor,
  stepMatch,
  TUNING,
} from './match';
import { createRng } from './rng';
import {
  mirrorDir,
  mirrorEvent,
  mirrorHumans,
  mirrorId,
  mirrorIntents,
  mirrorMatch,
  mirrorPoint,
  mirrorTeam,
} from './symmetry';
import type { Athlete, HumanIntents, Intent, MatchEvent, MatchState, Team, Vec } from './types';

const preset = PRESETS[0]!;
const IDLE: Intent = { move: { x: 0, y: 0 } };
const NO_CPU: ReadonlyMap<number, Intent> = new Map();
const W = COURT.width;
const H = COURT.height;
const MID_Y = H / 2;

function athlete(s: MatchState, id: number): Athlete {
  const a = s.athletes.find((x) => x.id === id);
  if (!a) throw new Error(`no athlete ${id}`);
  return a;
}

function place(s: MatchState, id: number, position: Vec, facing?: Vec): Athlete {
  const a = athlete(s, id);
  a.position = { ...position };
  if (facing) a.facing = { ...facing };
  return a;
}

/**
 * Park everyone in harmless spots: keepers in a box corner, home outfielders in the bottom-left
 * corner and away outfielders in the bottom-right corner (behind their own play).
 */
function park(s: MatchState): void {
  const k: Record<'home' | 'away', number> = { home: 0, away: 0 };
  for (const a of s.athletes) {
    if (a.role === 'keeper') {
      a.position =
        a.team === 'home'
          ? { x: TUNING.athleteRadius, y: GOAL_BOTTOM + TUNING.keeperBoxMargin }
          : { x: W - TUNING.athleteRadius, y: GOAL_BOTTOM + TUNING.keeperBoxMargin };
    } else {
      const x = 20 + 30 * k[a.team];
      a.position = { x: a.team === 'home' ? x : W - x, y: H - TUNING.athleteRadius };
      k[a.team] += 1;
    }
  }
}

function looseBall(s: MatchState, position: Vec, velocity: Vec = { x: 0, y: 0 }): void {
  s.ball.position = { ...position };
  s.ball.velocity = { ...velocity };
  s.ball.carrierId = null;
  s.ball.intendedReceiverId = null;
  s.ball.pickupBlockedId = null;
  s.ball.pickupBlockedTicks = 0;
}

function giveBall(s: MatchState, id: number): void {
  const a = athlete(s, id);
  s.ball.carrierId = id;
  s.ball.velocity = { x: 0, y: 0 };
  s.ball.position = {
    x: a.position.x + a.facing.x * TUNING.carryOffset,
    y: a.position.y + a.facing.y * TUNING.carryOffset,
  };
  s.ball.intendedReceiverId = null;
  s.ball.pickupBlockedId = null;
  s.ball.pickupBlockedTicks = 0;
}

function step(
  s: MatchState,
  human: Intent = IDLE,
  cpu: ReadonlyMap<number, Intent> = NO_CPU,
  times = 1,
): void {
  for (let i = 0; i < times; i += 1) stepMatch(s, human, cpu);
}

/** Step with idle input until the predicate holds, up to a limit. Returns ticks used. */
function stepUntil(s: MatchState, done: () => boolean, limit = 600): number {
  for (let i = 0; i < limit; i += 1) {
    if (done()) return i;
    stepMatch(s, IDLE, NO_CPU);
  }
  throw new Error('condition not reached');
}

const len = (v: Vec) => Math.hypot(v.x, v.y);

describe('createMatch', () => {
  it('starts 0-0 with ten athletes, a loose center ball, a controlled home outfielder and a full clock', () => {
    const s = createMatch(preset);
    expect(s.phase).toBe('playing');
    expect(s.athletes).toHaveLength(10);
    expect(s.score).toEqual({ home: 0, away: 0 });
    expect(s.ticksRemaining).toBe(MATCH_TICKS);
    expect(s.ticksRemaining).toBe(5400);
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.position).toEqual({ x: W / 2, y: H / 2 });
    expect(s.ball.velocity).toEqual({ x: 0, y: 0 });
    const c = athlete(s, s.controlledId.home!);
    expect(c.team).toBe('home');
    expect(c.role).toBe('field');
    expect(s.preset).toBe(preset);
  });

  it('matches the shared golden fixture', () => {
    for (const p of PRESETS) expect(createMatch(p)).toEqual(fixtureMatch(p));
  });

  it('returns fresh, unshared state', () => {
    const a = createMatch(preset);
    const b = createMatch(preset);
    a.athletes[0]!.position.x = -5;
    a.athletes[0]!.spawn.x = -5;
    a.ball.position.x = -5;
    a.score.home = 9;
    expect(b.athletes[0]!.position.x).not.toBe(-5);
    expect(b.athletes[0]!.spawn.x).not.toBe(-5);
    expect(b.ball.position.x).not.toBe(-5);
    expect(b.score.home).toBe(0);
  });
});

describe('clock', () => {
  it('counts down one tick per step and finishes at zero with no goal', () => {
    const s = createMatch(preset);
    step(s);
    expect(s.ticksRemaining).toBe(MATCH_TICKS - 1);
    s.ticksRemaining = 2;
    step(s);
    expect(s.phase).toBe('playing');
    step(s);
    expect(s.ticksRemaining).toBe(0);
    expect(s.phase).toBe('finished');
  });

  it('does nothing after full time', () => {
    const s = createMatch(preset);
    s.ticksRemaining = 1;
    step(s);
    expect(s.phase).toBe('finished');
    const snapshot = structuredClone(s);
    step(s, { move: { x: 1, y: 0 }, action: 'shootOrCheck' }, new Map([[7, { move: { x: -1, y: 0 } }]]), 30);
    expect(s).toEqual(snapshot);
  });
});

describe('movement', () => {
  it('moves at capped speed, normalizes diagonals and updates facing', () => {
    const s = createMatch(preset);
    const c = athlete(s, s.controlledId.home!);
    step(s, { move: { x: 3, y: 4 } }, NO_CPU, 30);
    const start = { ...c.position };
    step(s, { move: { x: 3, y: 4 } });
    const moved = { x: c.position.x - start.x, y: c.position.y - start.y };
    expect(len(moved)).toBeCloseTo(TUNING.fieldSpeed, 6);
    expect(len(c.velocity)).toBeCloseTo(TUNING.fieldSpeed, 6);
    expect(c.facing.x).toBeCloseTo(0.6, 6);
    expect(c.facing.y).toBeCloseTo(0.8, 6);
  });

  it('keeps facing when movement is zero', () => {
    const s = createMatch(preset);
    const c = athlete(s, s.controlledId.home!);
    step(s, { move: { x: 0, y: -1 } });
    step(s, IDLE);
    expect(c.facing).toEqual({ x: 0, y: -1 });
  });

  it('keeps athletes inside the boards', () => {
    const s = createMatch(preset);
    park(s);
    const c = place(s, s.controlledId.home!, { x: 20, y: 20 });
    step(s, { move: { x: -Math.SQRT1_2, y: -Math.SQRT1_2 } }, NO_CPU, 20);
    expect(c.position.x).toBeGreaterThanOrEqual(TUNING.athleteRadius);
    expect(c.position.y).toBeGreaterThanOrEqual(TUNING.athleteRadius);
  });

  it('keeps keepers near their own goal mouth', () => {
    const s = createMatch(preset);
    const cpu = new Map([
      [1, { move: { x: 1, y: 0 } }],
      [6, { move: { x: 0, y: -1 } }],
    ]);
    step(s, IDLE, cpu, 200);
    expect(athlete(s, 1).position.x).toBeLessThanOrEqual(TUNING.keeperBoxDepth);
    expect(athlete(s, 6).position.y).toBeGreaterThanOrEqual(GOAL_TOP - TUNING.keeperBoxMargin);
  });

  it('routes CPU intents to non-controlled athletes and ignores a CPU intent for the controlled one', () => {
    const s = createMatch(preset);
    const before3 = { ...athlete(s, 3).position };
    const before2 = { ...athlete(s, 2).position };
    step(s, IDLE, new Map([
      [2, { move: { x: 0, y: 1 } }],
      [3, { move: { x: 1, y: 0 } }],
    ]));
    expect(athlete(s, 2).position).toEqual(before2);
    expect(athlete(s, 3).position.x).toBeCloseTo(before3.x + TUNING.accel, 6);
  });
});

describe('manual switch', () => {
  it('picks the nearest other home outfielder to the ball', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 100 });
    place(s, 2, { x: 500, y: 130 }); // current, nearest but excluded (outside pickup reach)
    place(s, 3, { x: 560, y: 100 });
    place(s, 4, { x: 520, y: 140 }); // nearest other
    place(s, 1, { x: 60, y: 270 }); // keeper never eligible
    step(s, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(s.controlledId.home).toBe(4);
  });

  it('never selects a keeper even when it is nearest', () => {
    const s = createMatch(preset);
    looseBall(s, { x: 60, y: 270 });
    step(s, { move: { x: 0, y: 0 }, action: 'switch' });
    const c = athlete(s, s.controlledId.home!);
    expect(c.role).toBe('field');
    expect(c.id).not.toBe(KICKOFF_CONTROLLED_ID);
    expect(c.id).toBe(5); // the home defender is nearest the left keeper area
  });

  it('breaks distance ties by lower ID', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 270 });
    place(s, 4, { x: 500, y: 330 });
    place(s, 3, { x: 500, y: 210 });
    step(s, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(s.controlledId.home).toBe(3);
  });

  it('is allowed when an opponent carries and rejected when home has the ball', () => {
    const s = createMatch(preset);
    giveBall(s, 7);
    step(s, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(s.controlledId.home).not.toBe(KICKOFF_CONTROLLED_ID);

    const t = createMatch(preset);
    giveBall(t, 3);
    t.controlledId.home = 3;
    step(t, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(t.controlledId.home).toBe(3);

    const u = createMatch(preset);
    giveBall(u, 1); // home keeper in possession counts as home possession
    step(u, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(u.controlledId.home).toBe(KICKOFF_CONTROLLED_ID);
  });

  it('routes the same-tick human movement to the newly controlled athlete and ignores its CPU intent', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 100 });
    place(s, 2, { x: 300, y: 300 });
    const target = place(s, 4, { x: 520, y: 140 });
    const old = athlete(s, 2);
    const oldPos = { ...old.position };
    step(s, { move: { x: 0, y: 1 }, action: 'switch' }, new Map([[4, { move: { x: -1, y: 0 } }]]));
    expect(s.controlledId.home).toBe(4);
    expect(target.position.x).toBeCloseTo(520, 6);
    expect(target.position.y).toBeCloseTo(140 + TUNING.accel, 6);
    expect(old.position).toEqual(oldPos); // switched-out athlete idles with no CPU intent
  });
});

describe('possession', () => {
  it('collects a slow loose ball on contact and carries it ahead along facing', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 270 });
    place(s, 2, { x: 500 - TUNING.pickupRadius - 2, y: 270 }, { x: 1, y: 0 });
    athlete(s, 2).velocity = { x: TUNING.fieldSpeed, y: 0 };
    step(s, { move: { x: 1, y: 0 } });
    expect(s.ball.carrierId).toBe(2);
    step(s, { move: { x: 0, y: 1 } }, NO_CPU, 5);
    const c = athlete(s, 2);
    expect(s.ball.position.x).toBeCloseTo(c.position.x, 6);
    expect(s.ball.position.y).toBeCloseTo(c.position.y + TUNING.carryOffset, 6);
  });

  it('moves a carrier slower than a free outfielder', () => {
    expect(TUNING.carrierSpeed).toBeLessThan(TUNING.fieldSpeed);
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    step(s, { move: { x: 1, y: 0 } }, NO_CPU, 30);
    expect(len(c.velocity)).toBeCloseTo(TUNING.carrierSpeed, 6);
  });

  it('settles an exactly tied slow ball by the seeded coin, not by ID', () => {
    const winners = new Set<number | null>();
    for (let seed = 1; seed <= 40; seed += 1) {
      const s = createMatch(preset, { seed });
      park(s);
      looseBall(s, { x: 500, y: 270 });
      place(s, 8, { x: 510, y: 270 });
      place(s, 3, { x: 490, y: 270 });
      step(s);
      winners.add(s.ball.carrierId);
    }
    expect([...winners].sort()).toEqual([3, 8]);
  });

  it('transfers control when any home outfielder gains possession', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 100 });
    place(s, 3, { x: 505, y: 100 });
    step(s);
    expect(s.ball.carrierId).toBe(3);
    expect(s.controlledId.home).toBe(3);
  });

  it('does not hand control to a keeper that collects while its slot is AI-driven (spectate)', () => {
    // A human seat DOES hand control to the keeper (see "keeper control"); an AI-driven slot never.
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 60, y: 270 });
    place(s, 1, { x: 60, y: 275 });
    stepMatch(s, IDLE, new Map([[KICKOFF_CONTROLLED_ID, IDLE]]));
    expect(s.ball.carrierId).toBe(1);
    expect(s.controlledId.home).toBe(KICKOFF_CONTROLLED_ID);
  });

  it('lets a non-receiver pick up a fast ball only inside the smaller intercept radius', () => {
    const s = createMatch(preset);
    park(s);
    const off = (TUNING.interceptRadius + TUNING.pickupRadius) / 2; // inside pickup, outside intercept
    place(s, 8, { x: 505, y: 270 + off });
    looseBall(s, { x: 500, y: 270 }, { x: TUNING.passSpeed, y: 0 });
    step(s);
    expect(s.ball.carrierId).toBeNull();

    const t = createMatch(preset);
    park(t);
    place(t, 8, { x: 505, y: 270 + TUNING.interceptRadius - 1 });
    looseBall(t, { x: 500, y: 270 }, { x: TUNING.passSpeed, y: 0 });
    step(t);
    expect(t.ball.carrierId).toBe(8);
  });

  it('sweeps the ball path so a fast ball cannot skip an interceptor', () => {
    const s = createMatch(preset);
    park(s);
    // The athlete sits mid-path, outside intercept radius of both tick endpoints.
    const gap = TUNING.interceptRadius + 5;
    place(s, 8, { x: 500, y: 270 });
    looseBall(s, { x: 500 - gap, y: 270 }, { x: gap * 2, y: 0 });
    step(s);
    expect(s.ball.carrierId).toBe(8);
  });

  it('slows a loose ball with friction and eventually stops it', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 480, y: 100 }, { x: 0, y: 5 });
    step(s);
    expect(len(s.ball.velocity)).toBeLessThan(5);
    stepUntil(s, () => len(s.ball.velocity) === 0, 2000);
    expect(s.ball.velocity).toEqual({ x: 0, y: 0 });
  });
});

describe('passing', () => {
  function passSetup(): MatchState {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 2;
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    return s;
  }

  it('previews the teammate best aligned with facing and executes the same target', () => {
    const s = passSetup();
    place(s, 3, { x: 500, y: 200 }); // ~19 degrees off
    place(s, 4, { x: 420, y: 280 }); // ~5 degrees off, best aligned
    place(s, 5, { x: 200, y: 270 }); // behind
    step(s);
    expect(s.passTargetId.home).toBe(4);
    expect(passTargetFor(s, 2)).toBe(4);
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.intendedReceiverId).toBe(4);
    expect(s.ball.pickupBlockedId).toBe(2);
  });

  it('breaks alignment ties by nearer distance, then lower ID', () => {
    const s = passSetup();
    place(s, 5, { x: 500, y: 270 });
    place(s, 4, { x: 400, y: 270 });
    step(s);
    expect(s.passTargetId.home).toBe(4);

    const t = passSetup();
    place(t, 4, { x: 400, y: 330 });
    place(t, 3, { x: 400, y: 210 });
    t.athletes.forEach((a) => {
      if (a.id === 2) a.facing = { x: 1, y: 0 };
    });
    step(t);
    expect(t.passTargetId.home).toBe(3);
  });

  it('has no target and no pass when nobody is in the forward half-plane', () => {
    const s = passSetup();
    place(s, 3, { x: 250, y: 200 });
    place(s, 4, { x: 300, y: 400 }); // exactly perpendicular is not forward
    step(s);
    expect(s.passTargetId.home).toBeNull();
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.ball.carrierId).toBe(2);
  });

  it('never targets a keeper or an opponent', () => {
    const s = passSetup();
    place(s, 7, { x: 400, y: 270 });
    place(s, 6, { x: 900, y: 270 });
    step(s);
    expect(s.passTargetId.home).toBeNull();
  });

  it('only previews while the controlled athlete carries', () => {
    const s = passSetup();
    place(s, 4, { x: 420, y: 280 });
    step(s);
    expect(s.passTargetId.home).toBe(4);
    s.ball.carrierId = null;
    looseBall(s, { x: 700, y: 100 });
    step(s);
    expect(s.passTargetId.home).toBeNull();
  });

  it('uses facing updated by this tick movement', () => {
    const s = passSetup();
    place(s, 3, { x: 300, y: 120 }); // straight up
    place(s, 4, { x: 420, y: 270 }); // straight ahead
    step(s, { move: { x: 0, y: -1 }, action: 'pass' });
    expect(s.ball.intendedReceiverId).toBe(3);
  });

  it('completes a pass, transfers control and refreshes the preview', () => {
    const s = passSetup();
    place(s, 4, { x: 500, y: 270 });
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    stepUntil(s, () => s.ball.carrierId !== null, 120);
    expect(s.ball.carrierId).toBe(4);
    expect(s.controlledId.home).toBe(4);
    expect(s.ball.intendedReceiverId).toBeNull();
    expect(s.passTargetId.home).toBe(passTargetFor(s, 4));
  });

  it('can be intercepted by an opponent in the lane', () => {
    const s = passSetup();
    place(s, 4, { x: 600, y: 270 });
    place(s, 8, { x: 450, y: 272 });
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    stepUntil(s, () => s.ball.carrierId !== null, 120);
    expect(s.ball.carrierId).toBe(8);
    expect(s.controlledId.home).toBe(2);
  });

  it('blocks the passer from immediately re-collecting', () => {
    const s = passSetup();
    place(s, 4, { x: 600, y: 270 });
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    // Passer chases its own pass; it is blocked during the release window.
    for (let i = 0; i < TUNING.releasePickupBlockTicks - 1; i += 1) {
      step(s, { move: { x: 1, y: 0 } });
      expect(s.ball.carrierId).not.toBe(2);
    }
  });

  it('lets CPU athletes pass with the same rule', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 600, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 9, { x: 450, y: 280 });
    step(s, IDLE, new Map([[7, { move: { x: 0, y: 0 }, action: 'pass' }]]));
    expect(s.ball.intendedReceiverId).toBe(9);
    expect(passTargetFor(s, 7)).toBe(9);
  });
});

describe('shooting', () => {
  it('releases the ball along facing at shot speed', () => {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 2;
    place(s, 2, { x: 400, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.velocity.y).toBeCloseTo(0, 6);
    expect(s.ball.velocity.x).toBeGreaterThan(TUNING.slowBallSpeed);
    expect(s.ball.velocity.x).toBeLessThanOrEqual(TUNING.shotSpeed);
    expect(s.ball.pickupBlockedId).toBe(2);
  });

  it('scores a fast shot that would skip the goal line in one tick', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: W - 5, y: MID_Y }, { x: TUNING.shotSpeed, y: 0 });
    step(s);
    expect(s.score).toEqual({ home: 1, away: 0 });
  });

  it('lets a keeper save a shot on its line', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 6, { x: W - 30, y: MID_Y });
    looseBall(s, { x: W - 200, y: MID_Y }, { x: TUNING.shotSpeed, y: 0 });
    stepUntil(s, () => s.ball.carrierId !== null || s.phase !== 'playing', 60);
    expect(s.ball.carrierId).toBe(6);
    expect(s.score).toEqual({ home: 0, away: 0 });
  });

  it('lets a CPU keeper clear upfield with the same shot rule', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 6, { x: W - 40, y: MID_Y }, { x: -1, y: 0 });
    giveBall(s, 6);
    step(s, IDLE, new Map([[6, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }]]));
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.velocity.x).toBeLessThan(-TUNING.slowBallSpeed);
    // Released at clearance speed, then one tick of friction.
    expect(len(s.ball.velocity)).toBeCloseTo(TUNING.clearanceSpeed * TUNING.ballFriction, 6);
  });
});

describe('checks', () => {
  function checkSetup(): MatchState {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 2;
    place(s, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 2, { x: 500 - TUNING.checkRange + 4, y: 270 }, { x: 1, y: 0 });
    return s;
  }

  it('knocks the carrier off the ball, leaving a visible loose ball and a recovering carrier', () => {
    const s = checkSetup();
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.ball.carrierId).toBeNull();
    expect(len(s.ball.velocity)).toBeGreaterThan(0);
    expect(s.ball.pickupBlockedId).toBe(7);
    expect(athlete(s, 7).recoveryTicks).toBeGreaterThan(0);
    // The ball stays loose for several ticks before anyone collects it.
    step(s, IDLE, NO_CPU, 3);
    expect(s.ball.carrierId).toBeNull();
  });

  it('stops the checked athlete moving during recovery and prevents re-collection', () => {
    const s = checkSetup();
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    const victim = athlete(s, 7);
    const pos = { ...victim.position };
    const chase = new Map([[7, { move: { x: 1, y: 0 } }]]);
    step(s, IDLE, chase, 5);
    expect(victim.position).toEqual(pos);
    // Put the ball at the victim's feet: still blocked.
    looseBall(s, { ...victim.position });
    s.ball.pickupBlockedId = 7;
    s.ball.pickupBlockedTicks = 10;
    step(s);
    expect(s.ball.carrierId).not.toBe(7);
  });

  it('lets the checker win the loose ball', () => {
    const s = checkSetup();
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    let ticks = 0;
    while (s.ball.carrierId === null && ticks < 240) {
      const b = s.ball.position;
      const me = athlete(s, 2).position;
      const d = { x: b.x - me.x, y: b.y - me.y };
      const l = len(d) || 1;
      step(s, { move: { x: d.x / l, y: d.y / l } });
      ticks += 1;
    }
    expect(s.ball.carrierId).toBe(2);
  });

  it('leaves a loose ball even when the checker is pressed right up against the carrier', () => {
    const s = checkSetup();
    place(s, 2, { x: 494, y: 270 }, { x: 1, y: 0 });
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.ball.carrierId).toBeNull();
    const b = s.ball.position;
    const me = athlete(s, 2).position;
    expect(Math.hypot(b.x - me.x, b.y - me.y)).toBeGreaterThan(TUNING.interceptRadius);
  });

  it('spills the ball sideways toward the court center, never into the keeper net', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 1, { x: 60, y: 300 }, { x: 1, y: 0 });
    giveBall(s, 1);
    place(s, 7, { x: 90, y: 300 }, { x: -1, y: 0 });
    step(s, IDLE, new Map([[7, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }]]));
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.velocity.x).toBeCloseTo(0, 6);
    expect(s.ball.velocity.y).toBeLessThan(0); // up, toward the center line
    step(s, IDLE, NO_CPU, 120);
    expect(s.score).toEqual({ home: 0, away: 0 });
  });

  it('misses when the carrier is out of range or behind the checker', () => {
    const s = checkSetup();
    place(s, 2, { x: 500 - TUNING.checkRange - 10, y: 270 });
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.ball.carrierId).toBe(7);

    const t = checkSetup();
    athlete(t, 2).facing = { x: -1, y: 0 };
    step(t, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(t.ball.carrierId).toBe(7);
  });

  it('does not check a teammate', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 3, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 3);
    s.controlledId.home = 2;
    place(s, 2, { x: 480, y: 270 }, { x: 1, y: 0 });
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.ball.carrierId).toBe(3);
  });

  it('applies the same rule to a CPU checker against the human carrier', () => {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 2;
    place(s, 2, { x: 500, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    place(s, 7, { x: 530, y: 270 }, { x: -1, y: 0 });
    step(s, IDLE, new Map([[7, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }]]));
    expect(s.ball.carrierId).toBeNull();
    expect(athlete(s, 2).recoveryTicks).toBeGreaterThan(0);
    expect(s.ball.pickupBlockedId).toBe(2);
  });

  it('resolves simultaneous checks on one carrier by stable ID', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 3, { x: 475, y: 270 }, { x: 1, y: 0 }); // checks along +x
    place(s, 4, { x: 500, y: 240 }, { x: 0, y: 1 }); // checks along +y
    s.controlledId.home = 4;
    step(
      s,
      { move: { x: 0, y: 0 }, action: 'shootOrCheck' },
      new Map([[3, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }]]),
    );
    // ID 3 checks first (line +x, spill to its right, +y); ID 4 would have spilled it -x.
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.velocity.y).toBeGreaterThan(0);
    expect(s.ball.velocity.x).toBeCloseTo(0, 6);
  });
});

describe('scoring and boards', () => {
  it('awards home only when a loose ball crosses the right opening', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    step(s);
    expect(s.score).toEqual({ home: 1, away: 0 });
    expect(s.lastScoringTeam).toBe('home');
    expect(s.phase).toBe('goal');
  });

  it('awards away only when a loose ball crosses the left opening', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 4, y: MID_Y }, { x: -6, y: 0 });
    step(s);
    expect(s.score).toEqual({ home: 0, away: 1 });
    expect(s.lastScoringTeam).toBe('away');
  });

  it('rebounds off the end board outside the opening with no goal', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: W - 4, y: 100 }, { x: 6, y: 0 });
    step(s);
    expect(s.score).toEqual({ home: 0, away: 0 });
    expect(s.phase).toBe('playing');
    expect(s.ball.velocity.x).toBeLessThan(0);
    expect(s.ball.position.x).toBeLessThanOrEqual(W);
  });

  it('treats an exact post hit as a board impact', () => {
    for (const y of [GOAL_TOP, GOAL_BOTTOM]) {
      const s = createMatch(preset);
      park(s);
      looseBall(s, { x: W - 3, y }, { x: 6, y: 0 });
      step(s);
      expect(s.score).toEqual({ home: 0, away: 0 });
      expect(s.ball.velocity.x).toBeLessThan(0);
    }
  });

  it('scores just inside the posts', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 3, y: GOAL_TOP + 0.5 }, { x: -6, y: 0 });
    step(s);
    expect(s.score.away).toBe(1);
  });

  it('rebounds off side boards and corners', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 480, y: 3 }, { x: 0, y: -6 });
    step(s);
    expect(s.ball.velocity.y).toBeGreaterThan(0);
    expect(s.ball.position.y).toBeGreaterThanOrEqual(0);

    const t = createMatch(preset);
    park(t);
    looseBall(t, { x: W - 2, y: H - 2 }, { x: 6, y: 6 });
    step(t);
    expect(t.score).toEqual({ home: 0, away: 0 });
    expect(t.ball.velocity.x).toBeLessThan(0);
    expect(t.ball.velocity.y).toBeLessThan(0);
    expect(t.ball.position.x).toBeLessThanOrEqual(W);
    expect(t.ball.position.y).toBeLessThanOrEqual(H);
  });

  it('uses the crossing point, not the end point, to decide goal vs board', () => {
    // Diagonal ball crosses x = W inside the opening even though its end y is past the post.
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: W - 2, y: GOAL_BOTTOM - 3 }, { x: 8, y: 8 }); // crosses at y = 335
    step(s);
    expect(s.score.home).toBe(1);
  });

  it('scores a carried ball across the open goal line', () => {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 3;
    place(s, 3, { x: W - 40, y: MID_Y }, { x: 1, y: 0 });
    giveBall(s, 3);
    let ticks = 0;
    while (s.phase === 'playing' && ticks < 60) {
      step(s, { move: { x: 1, y: 0 } });
      ticks += 1;
    }
    expect(s.score).toEqual({ home: 1, away: 0 });
  });

  it('does not score a carried ball pushed into the board beside the goal', () => {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 3;
    place(s, 3, { x: W - 40, y: 100 }, { x: 1, y: 0 });
    giveBall(s, 3);
    step(s, { move: { x: 1, y: 0 } }, NO_CPU, 40);
    expect(s.score).toEqual({ home: 0, away: 0 });
    expect(s.ball.carrierId).toBe(3);
    expect(s.ball.position.x).toBeLessThanOrEqual(W);
  });

  it('counts an own goal for the other team', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    s.ball.pickupBlockedId = 7; // irrelevant to scoring
    s.ball.pickupBlockedTicks = 5;
    step(s);
    expect(s.score.home).toBe(1);
  });
});

describe('goal stoppage and kickoff', () => {
  function scoreHome(s: MatchState): void {
    park(s);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    step(s);
  }

  it('freezes the clock, counts the goal once and then resets to kickoff', () => {
    const s = createMatch(preset);
    s.ticksRemaining = 1000;
    athlete(s, 8).recoveryTicks = 200;
    scoreHome(s);
    expect(s.phase).toBe('goal');
    expect(s.ticksRemaining).toBe(999);
    expect(s.stoppageTicks).toBe(COURT.goalStoppageTicks);
    for (let i = 0; i < COURT.goalStoppageTicks - 1; i += 1) {
      step(s, { move: { x: 1, y: 0 }, action: 'shootOrCheck' }, new Map([[7, { move: { x: -1, y: 0 } }]]));
      expect(s.phase).toBe('goal');
      expect(s.ticksRemaining).toBe(999);
      expect(s.score).toEqual({ home: 1, away: 0 });
    }
    step(s);
    expect(s.phase).toBe('playing');
    expect(s.stoppageTicks).toBe(0);
    expect(s.ticksRemaining).toBe(999);
    expect(s.score).toEqual({ home: 1, away: 0 });
    for (const a of s.athletes) {
      expect(a.position).toEqual(a.spawn);
      expect(a.recoveryTicks).toBe(0);
    }
    expect(s.ball).toEqual({
      position: { x: W / 2, y: H / 2 },
      velocity: { x: 0, y: 0 },
      carrierId: null,
      intendedReceiverId: null,
      pickupBlockedId: null,
      pickupBlockedTicks: 0,
    });
    expect(s.controlledId.home).toBe(KICKOFF_CONTROLLED_ID);
    expect(athlete(s, 2).facing).toEqual({ x: 1, y: 0 });
    expect(athlete(s, 7).facing).toEqual({ x: -1, y: 0 });
    // Play resumes and the clock runs again.
    step(s);
    expect(s.ticksRemaining).toBe(998);
  });

  it('goes straight to full time with the updated score on a final-tick goal', () => {
    const s = createMatch(preset);
    s.ticksRemaining = 1;
    scoreHome(s);
    expect(s.phase).toBe('finished');
    expect(s.ticksRemaining).toBe(0);
    expect(s.score).toEqual({ home: 1, away: 0 });
    expect(s.stoppageTicks).toBe(0);
    const snapshot = structuredClone(s);
    step(s, IDLE, NO_CPU, 100);
    expect(s).toEqual(snapshot);
  });

  it('resolves a final-tick carried goal too', () => {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 3;
    place(s, 3, { x: W - TUNING.athleteRadius - 1, y: MID_Y }, { x: 1, y: 0 });
    giveBall(s, 3);
    s.ball.position = { x: W - 1, y: MID_Y };
    s.ticksRemaining = 1;
    step(s, { move: { x: 1, y: 0 } });
    expect(s.phase).toBe('finished');
    expect(s.score.home).toBe(1);
  });
});

describe('determinism', () => {
  it('produces identical states from identical inputs', () => {
    const run = () => {
      const s = createMatch(PRESETS[1]!);
      const cpu = new Map<number, Intent>([
        [7, { move: { x: -1, y: 0 } }],
        [8, { move: { x: -Math.SQRT1_2, y: Math.SQRT1_2 } }],
        [3, { move: { x: 1, y: 0 } }],
      ]);
      for (let i = 0; i < 400; i += 1) {
        const action = i % 37 === 0 ? 'shootOrCheck' : i % 23 === 0 ? 'pass' : undefined;
        stepMatch(s, action ? { move: { x: 1, y: 0 }, action } : { move: { x: 1, y: 0 } }, cpu);
      }
      return s;
    };
    expect(run()).toEqual(run());
  });

  it('does not mutate the intents it is given', () => {
    const s = createMatch(preset);
    const human: Intent = { move: { x: 3, y: 4 }, action: 'switch' };
    const cpu = new Map<number, Intent>([[7, { move: { x: -2, y: 0 }, action: 'pass' }]]);
    const humanCopy = structuredClone(human);
    const cpuCopy = structuredClone([...cpu]);
    step(s, human, cpu);
    expect(human).toEqual(humanCopy);
    expect([...cpu]).toEqual(cpuCopy);
  });
});

describe('full match smoke', () => {
  it('plays 90 seconds of chasing and shooting without leaving the court or producing NaN', () => {
    const s = createMatch(PRESETS[0]!);
    let ticks = 0;
    let goals = 0;
    let lastPhase = s.phase;
    while (s.phase !== 'finished' && ticks < MATCH_TICKS + 200 * COURT.goalStoppageTicks) {
      const cpu = new Map<number, Intent>();
      for (const a of s.athletes) {
        const d = { x: s.ball.position.x - a.position.x, y: s.ball.position.y - a.position.y };
        const l = len(d) || 1;
        const carrying = s.ball.carrierId === a.id;
        const goalX = a.team === 'home' ? W : 0;
        const aim = carrying ? { x: goalX - a.position.x, y: MID_Y - a.position.y } : d;
        const al = len(aim) || 1;
        const shootNow = carrying && Math.abs(goalX - a.position.x) < 250 && ticks % 5 === 0;
        const checkNow = !carrying && l < 30 && ticks % 7 === 0;
        const intent: Intent = { move: { x: aim.x / al, y: aim.y / al } };
        if (shootNow || checkNow) intent.action = 'shootOrCheck';
        cpu.set(a.id, intent);
      }
      const humanCpu = cpu.get(s.controlledId.home!) ?? IDLE;
      stepMatch(s, humanCpu, cpu);
      if (s.phase === 'goal' && lastPhase === 'playing') goals += 1;
      lastPhase = s.phase;
      ticks += 1;
      for (const a of s.athletes) {
        expect(Number.isFinite(a.position.x) && Number.isFinite(a.position.y)).toBe(true);
        expect(a.position.x).toBeGreaterThanOrEqual(0);
        expect(a.position.x).toBeLessThanOrEqual(W);
      }
      expect(Number.isFinite(s.ball.position.x) && Number.isFinite(s.ball.position.y)).toBe(true);
      if (s.phase === 'playing') {
        expect(s.ball.position.x).toBeGreaterThanOrEqual(0);
        expect(s.ball.position.x).toBeLessThanOrEqual(W);
        expect(s.ball.position.y).toBeGreaterThanOrEqual(0);
        expect(s.ball.position.y).toBeLessThanOrEqual(H);
      }
    }
    expect(s.phase).toBe('finished');
    expect(s.ticksRemaining).toBe(0);
    expect(ticks).toBe(MATCH_TICKS + goals * COURT.goalStoppageTicks);
    expect(s.score.home + s.score.away).toBeGreaterThanOrEqual(goals);
  });
});

// ---------------------------------------------------------------------------
// Refinement: feel, controls and counters

describe('acceleration and deceleration', () => {
  it('builds speed from rest at the acceleration rate and caps at top speed', () => {
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 300, y: 270 });
    step(s, { move: { x: 1, y: 0 } });
    expect(len(c.velocity)).toBeCloseTo(TUNING.accel, 6);
    expect(c.position.x).toBeCloseTo(300 + TUNING.accel, 6);
    step(s, { move: { x: 1, y: 0 } }, NO_CPU, 40);
    expect(len(c.velocity)).toBeCloseTo(TUNING.fieldSpeed, 6);
  });

  it('slides to a stop at the deceleration rate after movement is released', () => {
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 300, y: 270 });
    step(s, { move: { x: 1, y: 0 } }, NO_CPU, 40);
    const x0 = c.position.x;
    step(s, IDLE);
    expect(c.position.x).toBeGreaterThan(x0);
    expect(len(c.velocity)).toBeCloseTo(TUNING.fieldSpeed - TUNING.decel, 6);
    step(s, IDLE, NO_CPU, Math.ceil(TUNING.fieldSpeed / TUNING.decel));
    expect(c.velocity).toEqual({ x: 0, y: 0 });
  });

  it('scales top speed by the move vector length', () => {
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 300, y: 270 });
    step(s, { move: { x: 0.5, y: 0 } }, NO_CPU, 40);
    expect(len(c.velocity)).toBeCloseTo(TUNING.fieldSpeed * 0.5, 6);
    expect(c.facing).toEqual({ x: 1, y: 0 });
  });

  it('turns facing immediately with the held direction and starts moving the new way', () => {
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 300, y: 270 });
    step(s, { move: { x: 1, y: 0 } }, NO_CPU, 40);
    step(s, { move: { x: -1, y: 0 } });
    expect(c.facing).toEqual({ x: -1, y: 0 });
    expect(c.velocity.x).toBeCloseTo(-TUNING.accel, 6); // turn-assist: already heading the new way
  });

  it('stops velocity into the boards', () => {
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 300, y: TUNING.athleteRadius + 1 });
    step(s, { move: { x: 0, y: -1 } }, NO_CPU, 20);
    expect(c.position.y).toBe(TUNING.athleteRadius);
    expect(c.velocity.y).toBe(0);
  });

  it('applies the same acceleration to CPU athletes', () => {
    const s = createMatch(preset);
    park(s);
    const a = place(s, 8, { x: 600, y: 270 });
    step(s, IDLE, new Map([[8, { move: { x: -1, y: 0 } }]]));
    expect(a.position.x).toBeCloseTo(600 - TUNING.accel, 6);
  });

  it('freezes a checked athlete in place', () => {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 2;
    place(s, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    athlete(s, 7).velocity = { x: -2, y: 0 };
    place(s, 2, { x: 470, y: 270 }, { x: 1, y: 0 });
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(athlete(s, 7).velocity).toEqual({ x: 0, y: 0 });
  });
});

describe('sprint and stamina', () => {
  function runner(): { s: MatchState; c: Athlete } {
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 100, y: 100 });
    return { s, c };
  }

  it('raises top speed and drains stamina while held and moving', () => {
    const { s, c } = runner();
    step(s, { move: { x: 1, y: 0 }, sprint: true }, NO_CPU, 30);
    expect(len(c.velocity)).toBeCloseTo(TUNING.fieldSpeed * TUNING.sprintMultiplier, 6);
    expect(c.stamina).toBeCloseTo(1 - 30 * TUNING.staminaDrain, 6);
  });

  it('does not drain stamina when sprint is held without moving', () => {
    const { s, c } = runner();
    c.stamina = 0.5;
    step(s, { move: { x: 0, y: 0 }, sprint: true }, NO_CPU, 10);
    expect(c.stamina).toBeGreaterThan(0.5);
  });

  it('refills stamina while not sprinting, up to full', () => {
    const { s, c } = runner();
    c.stamina = 0.5;
    step(s, { move: { x: 1, y: 0 } }, NO_CPU, 10);
    expect(c.stamina).toBeCloseTo(0.5 + 10 * TUNING.staminaRegen, 6);
    step(s, IDLE, NO_CPU, Math.ceil(1 / TUNING.staminaRegen));
    expect(c.stamina).toBe(1);
  });

  it('locks sprint after exhaustion until stamina recovers to the restart level', () => {
    const { s, c } = runner();
    const sprintRight: Intent = { move: { x: 1, y: 0 }, sprint: true };
    const sprintLeft: Intent = { move: { x: -1, y: 0 }, sprint: true };
    let dir = sprintRight;
    let guard = 0;
    while (c.stamina > 0 && guard++ < 1000) {
      if (c.position.x > 800) dir = sprintLeft;
      if (c.position.x < 150) dir = sprintRight;
      step(s, dir);
    }
    expect(c.stamina).toBe(0);
    // Still holding sprint: no boost until restart stamina is reached.
    let ticks = 0;
    while (c.stamina < TUNING.sprintRestartStamina && ticks < 1000) {
      if (c.position.x > 800) dir = sprintLeft;
      if (c.position.x < 150) dir = sprintRight;
      step(s, dir);
      ticks += 1;
      if (ticks > 10) expect(len(c.velocity)).toBeLessThanOrEqual(TUNING.fieldSpeed + 1e-9);
    }
    expect(ticks).toBe(Math.ceil(TUNING.sprintRestartStamina / TUNING.staminaRegen));
    step(s, dir, NO_CPU, 10);
    expect(len(c.velocity)).toBeGreaterThan(TUNING.fieldSpeed);
  });

  it('applies to carriers and CPU athletes too', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 800, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    step(s, IDLE, new Map([[7, { move: { x: -1, y: 0 }, sprint: true }]]), 30);
    expect(len(athlete(s, 7).velocity)).toBeCloseTo(TUNING.carrierSpeed * TUNING.sprintMultiplier, 6);
    expect(athlete(s, 7).stamina).toBeLessThan(1);
  });

  it('resets velocity and stamina at kickoff', () => {
    const s = createMatch(preset);
    park(s);
    for (const a of s.athletes) {
      a.velocity = { x: 1, y: 1 };
      a.stamina = 0.1;
    }
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    step(s);
    step(s, IDLE, NO_CPU, COURT.goalStoppageTicks);
    expect(s.phase).toBe('playing');
    for (const a of s.athletes) {
      expect(a.velocity).toEqual({ x: 0, y: 0 });
      expect(a.stamina).toBe(1);
    }
    expect(s.autoSwitch.home).toEqual({ candidateId: null, ticks: 0 });
  });
});

describe('aim and pass cone', () => {
  function carrierSetup(): MatchState {
    const s = createMatch(preset);
    park(s);
    s.controlledId.home = 2;
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    return s;
  }

  it('shoots along the direction held on the press tick', () => {
    const s = carrierSetup();
    step(s, { move: { x: 0, y: -1 }, action: 'shootOrCheck' });
    expect(s.ball.velocity.x).toBeCloseTo(0, 6);
    expect(s.ball.velocity.y).toBeLessThan(-TUNING.slowBallSpeed);
  });

  it('falls back to facing when no direction is held', () => {
    const s = carrierSetup();
    athlete(s, 2).facing = { x: 0, y: 1 };
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.ball.velocity.y).toBeGreaterThan(TUNING.slowBallSpeed);
  });

  it('ignores teammates ahead but outside the pass cone', () => {
    const s = carrierSetup();
    const angle = Math.acos(TUNING.passConeCos) + 0.1;
    place(s, 3, { x: 300 + 150 * Math.cos(angle), y: 270 - 150 * Math.sin(angle) });
    step(s);
    expect(s.passTargetId.home).toBeNull();
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.ball.carrierId).toBe(2);
  });

  it('targets a teammate just inside the cone and previews it', () => {
    const s = carrierSetup();
    const angle = Math.acos(TUNING.passConeCos) - 0.1;
    place(s, 3, { x: 300 + 150 * Math.cos(angle), y: 270 - 150 * Math.sin(angle) });
    step(s);
    expect(s.passTargetId.home).toBe(3);
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.ball.intendedReceiverId).toBe(3);
  });

  it('previews the target for the currently held direction', () => {
    const s = carrierSetup();
    place(s, 3, { x: 300, y: 120 });
    place(s, 4, { x: 450, y: 270 });
    step(s, { move: { x: 1, y: 0 } });
    expect(s.passTargetId.home).toBe(4);
    step(s, { move: { x: 0, y: -1 } });
    expect(s.passTargetId.home).toBe(3);
    step(s, { move: { x: 0, y: -1 }, action: 'pass' });
    expect(s.ball.intendedReceiverId).toBe(3);
  });
});

describe('Space switch (pass without the ball)', () => {
  it('is a switch request when the controlled athlete is not carrying', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 100 });
    place(s, 2, { x: 300, y: 300 });
    place(s, 4, { x: 540, y: 140 });
    step(s, { move: { x: 0, y: 1 }, action: 'pass' });
    expect(s.controlledId.home).toBe(4);
    expect(athlete(s, 4).velocity.y).toBeCloseTo(TUNING.accel, 6);
    expect(s.stats.home.passes).toBe(0);
  });

  it('is rejected like a manual switch while a home teammate carries', () => {
    const s = createMatch(preset);
    park(s);
    giveBall(s, 1);
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.controlledId.home).toBe(KICKOFF_CONTROLLED_ID);
    expect(s.ball.carrierId).toBe(1);
  });

  it('still passes when the controlled athlete carries', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    place(s, 4, { x: 450, y: 270 });
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.controlledId.home).toBe(2);
    expect(s.ball.intendedReceiverId).toBe(4);
  });

  it('does nothing for a CPU athlete without the ball', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 700, y: 100 });
    step(s, IDLE, new Map([[7, { move: { x: 0, y: 0 }, action: 'pass' }]]));
    expect(s.controlledId.home).toBe(KICKOFF_CONTROLLED_ID);
    expect(s.ball.carrierId).toBeNull();
  });
});

describe('auto-switch', () => {
  /** Ball loose near athlete 3, controlled athlete 2 far away; everyone stationary. */
  function farSetup(): MatchState {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 600, y: 100 });
    place(s, 2, { x: 300, y: 400 });
    place(s, 3, { x: 640, y: 100 });
    return s;
  }

  it('moves control to the home outfielder nearest the ball after the hysteresis window', () => {
    const s = farSetup();
    for (let i = 1; i < TUNING.autoSwitchTicks; i += 1) {
      step(s);
      expect(s.controlledId.home).toBe(2);
      expect(s.autoSwitch.home).toEqual({ candidateId: 3, ticks: i });
    }
    step(s);
    expect(s.controlledId.home).toBe(3);
    expect(s.autoSwitch.home).toEqual({ candidateId: null, ticks: 0 });
  });

  it('restarts the count when the best candidate changes, so control does not flicker', () => {
    const s = farSetup();
    place(s, 4, { x: 600, y: 140 });
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks - 2);
    expect(s.autoSwitch.home.candidateId).toBe(3);
    // Athlete 4 becomes nearest just before 3 would take over.
    place(s, 4, { x: 600, y: 125 });
    step(s);
    expect(s.autoSwitch.home).toEqual({ candidateId: 4, ticks: 1 });
    expect(s.controlledId.home).toBe(2);
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks - 1);
    expect(s.controlledId.home).toBe(4);
  });

  it('resets when the controlled athlete is already nearest', () => {
    const s = farSetup();
    step(s, IDLE, NO_CPU, 5);
    place(s, 2, { x: 600, y: 125 });
    step(s);
    expect(s.autoSwitch.home).toEqual({ candidateId: null, ticks: 0 });
    expect(s.controlledId.home).toBe(2);
  });

  it('works while the opponent carries', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 600, y: 100 }, { x: 1, y: 0 });
    giveBall(s, 7);
    place(s, 2, { x: 900, y: 450 }); // controlled, beaten: cannot cut the run off
    place(s, 3, { x: 560, y: 100 }); // can
    step(s, IDLE, NO_CPU, TUNING.defendSwitchTicks); // a human seat defending uses the defensive window
    expect(s.controlledId.home).toBe(3);
  });

  it('never runs while home holds the ball and clears the count', () => {
    const s = farSetup();
    step(s, IDLE, NO_CPU, 5);
    giveBall(s, 1);
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks * 2);
    expect(s.controlledId.home).toBe(2);
    expect(s.autoSwitch.home).toEqual({ candidateId: null, ticks: 0 });
  });

  it('a manual switch resets the hysteresis', () => {
    const s = farSetup();
    place(s, 4, { x: 600, y: 160 });
    step(s, IDLE, NO_CPU, 10);
    expect(s.autoSwitch.home).toEqual({ candidateId: 3, ticks: 10 });
    step(s, { move: { x: 0, y: 0 }, action: 'switch' }); // manual -> 3 (nearest other)
    expect(s.controlledId.home).toBe(3);
    expect(s.autoSwitch.home).toEqual({
      candidateId: null,
      ticks: 0,
      manualHoldTicks: TUNING.manualSwitchHoldTicks - 1,
    });
  });

  it('holds a manual pick against auto-switch for the grace window, then resumes', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 600, y: 100 });
    place(s, 3, { x: 640, y: 100 }); // nearest
    place(s, 4, { x: 600, y: 190 }); // second nearest, but 50 units farther than 3
    s.controlledId.home = 3;
    // Space without the ball: manual switch to the second nearest (4).
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.controlledId.home).toBe(4);
    for (let i = 1; i < TUNING.manualSwitchHoldTicks; i += 1) {
      step(s);
      expect(s.controlledId.home).toBe(4);
      expect(s.autoSwitch.home.candidateId).toBeNull();
    }
    expect(s.autoSwitch.home.manualHoldTicks ?? 0).toBe(0);
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks - 1);
    expect(s.controlledId.home).toBe(4);
    step(s);
    expect(s.controlledId.home).toBe(3);
  });

  it('starts no grace window for a rejected manual switch', () => {
    const s = createMatch(preset);
    park(s);
    giveBall(s, 1);
    step(s, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(s.autoSwitch.home.manualHoldTicks ?? 0).toBe(0);
  });

  it('a new manual switch restarts the grace window', () => {
    const s = farSetup();
    place(s, 4, { x: 600, y: 160 });
    step(s, { move: { x: 0, y: 0 }, action: 'switch' }); // 2 -> 3
    step(s, IDLE, NO_CPU, 30);
    step(s, { move: { x: 0, y: 0 }, action: 'switch' }); // 3 -> 4
    expect(s.controlledId.home).toBe(4);
    expect(s.autoSwitch.home.manualHoldTicks).toBe(TUNING.manualSwitchHoldTicks - 1);
  });

  it('clears the grace window at kickoff', () => {
    const s = farSetup();
    place(s, 4, { x: 600, y: 160 });
    step(s, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(s.autoSwitch.home.manualHoldTicks).toBeGreaterThan(0);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    step(s);
    step(s, IDLE, NO_CPU, COURT.goalStoppageTicks);
    expect(s.phase).toBe('playing');
    expect(s.autoSwitch.home.manualHoldTicks ?? 0).toBe(0);
  });

  it('does not pick keepers', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 130, y: 270 });
    place(s, 1, { x: 100, y: 270 }); // nearest, but outside pickup reach and never eligible
    place(s, 2, { x: 400, y: 270 });
    place(s, 5, { x: 200, y: 270 });
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks);
    expect(s.controlledId.home).toBe(5);
  });
});

describe('tick counter', () => {
  it('counts steps in playing and goal phases and stops at full time', () => {
    const s = createMatch(preset);
    expect(s.tick).toBe(0);
    step(s, IDLE, NO_CPU, 3);
    expect(s.tick).toBe(3);
    park(s);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    step(s);
    expect(s.phase).toBe('goal');
    expect(s.tick).toBe(4);
    step(s, IDLE, NO_CPU, 5);
    expect(s.tick).toBe(9);
    s.phase = 'playing';
    s.ticksRemaining = 1;
    step(s);
    expect(s.tick).toBe(10);
    step(s, IDLE, NO_CPU, 5);
    expect(s.tick).toBe(10);
  });
});

describe('stats', () => {
  it('counts shots, including keeper clearances, for the shooter team', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.stats.home.shots).toBe(1);
    giveBall(s, 6);
    step(s, IDLE, new Map([[6, { move: { x: -1, y: 0 }, action: 'shootOrCheck' }]]));
    expect(s.stats.away.shots).toBe(1);
    expect(s.stats.home.shots).toBe(1);
  });

  it('counts pass releases and completions by the intended receiver', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    place(s, 4, { x: 500, y: 270 });
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    expect(s.stats.home.passes).toBe(1);
    expect(s.stats.home.completedPasses).toBe(0);
    stepUntil(s, () => s.ball.carrierId !== null, 120);
    expect(s.ball.carrierId).toBe(4);
    expect(s.stats.home.completedPasses).toBe(1);
  });

  it('does not count an intercepted pass as completed', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    place(s, 4, { x: 600, y: 270 });
    place(s, 8, { x: 450, y: 272 });
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    stepUntil(s, () => s.ball.carrierId !== null, 120);
    expect(s.ball.carrierId).toBe(8);
    expect(s.stats.home.passes).toBe(1);
    expect(s.stats.home.completedPasses).toBe(0);
  });

  it('counts only successful checks, for the checker team', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 2, { x: 400, y: 270 }, { x: 1, y: 0 });
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }); // out of range
    expect(s.stats.home.checks).toBe(0);
    place(s, 2, { x: 470, y: 270 });
    step(s, { move: { x: 0, y: 0 }, action: 'shootOrCheck' });
    expect(s.stats.home.checks).toBe(1);
    expect(s.stats.away.checks).toBe(0);
  });

  it('splits every playing tick into possession or loose, and skips stoppage', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 600, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    step(s, IDLE, NO_CPU, 4);
    expect(s.stats.away.possessionTicks).toBe(4);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    step(s); // goal tick: ball loose
    expect(s.stats.looseTicks).toBe(1);
    step(s, IDLE, NO_CPU, 10); // stoppage
    const st = s.stats;
    expect(st.home.possessionTicks + st.away.possessionTicks + st.looseTicks).toBe(5);
  });

  it('accounts for every regulation tick over a full match', () => {
    const s = createMatch(preset);
    let guard = 0;
    while (s.phase !== 'finished' && guard++ < 20000) {
      const cpu = new Map<number, Intent>();
      for (const a of s.athletes) {
        const d = { x: s.ball.position.x - a.position.x, y: s.ball.position.y - a.position.y };
        const l = len(d) || 1;
        const carrying = s.ball.carrierId === a.id;
        const intent: Intent = { move: { x: d.x / l, y: d.y / l } };
        if (carrying && guard % 11 === 0) intent.action = guard % 2 ? 'pass' : 'shootOrCheck';
        if (!carrying && l < 30 && guard % 7 === 0) intent.action = 'shootOrCheck';
        cpu.set(a.id, intent);
      }
      stepMatch(s, cpu.get(s.controlledId.home!) ?? IDLE, cpu);
    }
    const st = s.stats;
    expect(st.home.possessionTicks + st.away.possessionTicks + st.looseTicks).toBe(MATCH_TICKS);
    expect(st.home.shots + st.away.shots).toBeGreaterThan(0);
    expect(st.home.checks + st.away.checks).toBeGreaterThan(0);
    for (const t of ['home', 'away'] as const) {
      expect(st[t].completedPasses).toBeLessThanOrEqual(st[t].passes);
    }
  });
});

// ---------------------------------------------------------------------------
// Side fairness: home and away follow identical rules (polish lane, sim-fair)

const MIRROR_ID = mirrorId;
const mirrorIdOrNull = (id: number | null) => (id === null ? null : mirrorId(id));
const other = mirrorTeam;
const mPos = mirrorPoint;
const mDir = mirrorDir;
/** Contract mirror (lead's symmetry.ts): x -> 960 - x, home i <-> away i + 5, same seed and tick. */
const mirrorState = (s: MatchState): MatchState => structuredClone(mirrorMatch(s));

/**
 * Step with each control slot (home, away, or the mirrored state's away slot) receiving its own
 * cpu intent, or idling without one. A slot whose athlete has no cpu entry is a human seat.
 */
function stepBoth(s: MatchState, cpu: ReadonlyMap<number, Intent>): void {
  stepMatch(s, aiHumans(s, cpu), cpu);
}

function expectMirrored(a: MatchState, b: MatchState, where = ''): void {
  const close = (x: number, y: number, what: string) =>
    expect(Math.abs(x - y), `${where} ${what}: ${x} vs ${y}`).toBeLessThan(1e-6);
  for (const p of a.athletes) {
    const q = b.athletes.find((x) => x.id === MIRROR_ID(p.id))!;
    expect(q.team).toBe(other(p.team));
    close(p.position.x, W - q.position.x, `athlete ${p.id} x`);
    close(p.position.y, q.position.y, `athlete ${p.id} y`);
    close(p.velocity.x, -q.velocity.x, `athlete ${p.id} vx`);
    close(p.velocity.y, q.velocity.y, `athlete ${p.id} vy`);
    close(p.facing.x, -q.facing.x, `athlete ${p.id} fx`);
    close(p.facing.y, q.facing.y, `athlete ${p.id} fy`);
    close(p.stamina, q.stamina, `athlete ${p.id} stamina`);
    expect(q.graceTicks, `${where} athlete ${p.id} grace`).toBe(p.graceTicks);
    expect(q.recoveryTicks, `${where} athlete ${p.id} recovery`).toBe(p.recoveryTicks);
  }
  expect(b.ball.carrierId, `${where} carrier`).toBe(mirrorIdOrNull(a.ball.carrierId));
  expect(b.ball.intendedReceiverId, `${where} receiver`).toBe(mirrorIdOrNull(a.ball.intendedReceiverId));
  expect(b.ball.pickupBlockedId, `${where} blocked`).toBe(mirrorIdOrNull(a.ball.pickupBlockedId));
  expect(b.ball.pickupBlockedTicks).toBe(a.ball.pickupBlockedTicks);
  close(a.ball.position.x, W - b.ball.position.x, 'ball x');
  close(a.ball.position.y, b.ball.position.y, 'ball y');
  close(a.ball.velocity.x, -b.ball.velocity.x, 'ball vx');
  close(a.ball.velocity.y, b.ball.velocity.y, 'ball vy');
  expect(b.score, `${where} score`).toEqual({ home: a.score.away, away: a.score.home });
  expect(b.controlledId, `${where} controlled`).toEqual({
    home: mirrorIdOrNull(a.controlledId.away),
    away: mirrorIdOrNull(a.controlledId.home),
  });
  expect(b.passTargetId, `${where} preview`).toEqual({
    home: mirrorIdOrNull(a.passTargetId.away),
    away: mirrorIdOrNull(a.passTargetId.home),
  });
  expect(b.autoSwitch.home.manualHoldTicks ?? 0, `${where} hold`).toBe(a.autoSwitch.away.manualHoldTicks ?? 0);
  expect(b.autoSwitch.away.manualHoldTicks ?? 0, `${where} hold`).toBe(a.autoSwitch.home.manualHoldTicks ?? 0);
  expect(b.phase).toBe(a.phase);
  expect(b.ticksRemaining).toBe(a.ticksRemaining);
  expect(b.stats.home).toEqual(a.stats.away);
  expect(b.stats.away).toEqual(a.stats.home);
  expect(b.stats.looseTicks).toBe(a.stats.looseTicks);
}

/** Runs a scenario and its mirror side by side, comparing after every tick. */
function runMirrored(
  s: MatchState,
  intentsAt: (tick: number, state: MatchState) => ReadonlyMap<number, Intent>,
  ticks: number,
  where = '',
): MatchState {
  const m = mirrorState(s);
  for (let t = 0; t < ticks; t += 1) {
    const cpu = intentsAt(t, s);
    stepBoth(s, cpu);
    stepBoth(m, mirrorIntents(cpu));
    expectMirrored(s, m, `${where} tick ${t}`);
  }
  return s;
}

describe('side fairness: mirror symmetry', () => {
  it('mirrors the kickoff slots, facing and keeper boxes exactly', () => {
    SPAWNS.home.forEach((slot, i) => {
      const away = SPAWNS.away[i]!;
      expect(away.id).toBe(MIRROR_ID(slot.id));
      expect(away.role).toBe(slot.role);
      expect(away.position).toEqual(mPos(slot.position));
    });
    expect(KICKOFF_FACING.away).toEqual(mDir(KICKOFF_FACING.home));
    expect(GOAL_TOP + GOAL_BOTTOM).toBe(H);
    // Keepers pushed into every corner of their box end up mirrored.
    const s = createMatch(preset);
    for (const move of [{ x: 1, y: 1 }, { x: -1, y: -1 }, { x: 1, y: -1 }, { x: -1, y: 1 }]) {
      runMirrored(s, () => new Map([[1, { move }], [6, { move: mDir(move) }]]), 120, 'keeper box');
    }
  });

  it('mirrors a loose-ball pickup', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 610, y: 205 }, { x: -1.2, y: 0.7 });
    place(s, 8, { x: 650, y: 190 });
    place(s, 3, { x: 420, y: 330 });
    runMirrored(s, () => new Map([[8, { move: { x: -0.8, y: 0.6 } }], [3, { move: { x: 0.6, y: -0.8 } }]]), 40, 'pickup');
    expect(s.ball.carrierId).not.toBeNull();
  });

  it('mirrors a check, the spill and the recovery', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 520, y: 180 }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 3, { x: 492, y: 190 }, { x: 1, y: 0 });
    runMirrored(s, (t) => new Map([[3, t === 0 ? { move: { x: 0, y: 0 }, action: 'shootOrCheck' } : IDLE]]), 40, 'check');
    expect(s.stats.home.checks).toBe(1);
  });

  it('mirrors a pass and its completion', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 9, { x: 640, y: 300 }, { x: -1, y: 0 });
    giveBall(s, 9);
    place(s, 7, { x: 430, y: 250 });
    runMirrored(s, (t) => new Map([[9, t === 0 ? { move: { x: -1, y: -0.1 }, action: 'pass' } : IDLE]]), 60, 'pass');
    expect(s.stats.away.completedPasses).toBe(1);
  });

  it('mirrors a shot across the goal line and the goal it scores', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 3, { x: 870, y: 250 }, { x: 1, y: 0 });
    giveBall(s, 3);
    runMirrored(s, (t) => new Map([[3, t === 0 ? { move: { x: 1, y: 0.05 }, action: 'shootOrCheck' } : IDLE]]), 12, 'shot');
    expect(s.score.home).toBe(1);
  });

  it('mirrors post, end-board and corner rebounds', () => {
    for (const [pos, vel] of [
      [{ x: W - 5, y: GOAL_TOP }, { x: 9, y: -0.4 }],
      [{ x: W - 5, y: 120 }, { x: 9, y: -2 }],
      [{ x: W - 4, y: H - 4 }, { x: 7, y: 6 }],
      [{ x: 30, y: 20 }, { x: -8, y: -5 }],
    ] as [Vec, Vec][]) {
      const s = createMatch(preset);
      park(s);
      looseBall(s, pos, vel);
      runMirrored(s, () => NO_CPU, 30, `rebound ${pos.x},${pos.y}`);
      expect(s.score).toEqual({ home: 0, away: 0 });
    }
  });

  it('mirrors a keeper save and clearance', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 6, { x: W - 30, y: 265 });
    looseBall(s, { x: W - 220, y: 280 }, { x: TUNING.shotSpeed, y: -0.2 });
    runMirrored(s, (t) => new Map([[6, t === 20 ? { move: { x: -1, y: 0.2 }, action: 'shootOrCheck' } : IDLE]]), 40, 'save');
    expect(s.stats.away.shots).toBe(1);
  });

  it('mirrors sprinting and stamina', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 4, { x: 200, y: 200 });
    place(s, 9, { x: 700, y: 330 });
    runMirrored(s, () => new Map([
      [4, { move: { x: 0.9, y: 0.3 }, sprint: true }],
      [9, { move: { x: -0.2, y: -0.7 }, sprint: true }],
    ]), 200, 'sprint');
  });

  /**
   * Mirror equivalence over seeded states: step(mirror(s), mirror(i)) == mirror(step(s, i)).
   * Intended exceptions, both excluded here and covered separately:
   * - the human-controlled athlete: a `pass` from the controlled athlete without the ball is a
   *   switch request, and control/auto-switch exist for home only (the AI never sends either,
   *   and the controlled athlete otherwise moves under the same rules);
   * - exact same-tick cross-team contests: the seeded per-tick coin picks which team resolves
   *   first, which is fair in distribution but by design not mirror-equivariant.
   */
  it('is mirror-equivalent over seeded randomized states (one side acts per tick)', () => {
    const rng = createRng(20261125);
    const r = (lo: number, hi: number) => lo + (hi - lo) * rng();
    for (let scenario = 0; scenario < 60; scenario += 1) {
      const s = createMatch(PRESETS[scenario % 2]!, { seed: scenario + 1 });
      for (const a of s.athletes) {
        a.position =
          a.role === 'keeper'
            ? { x: a.team === 'home' ? r(15, 95) : r(865, 945), y: r(170, 370) }
            : { x: r(20, 940), y: r(20, 520) };
        const ang = r(0, Math.PI * 2);
        a.facing = { x: Math.cos(ang), y: Math.sin(ang) };
        a.velocity = { x: r(-2, 2), y: r(-2, 2) };
        a.stamina = r(0, 1);
      }
      if (rng() < 0.5) giveBall(s, 1 + Math.floor(rng() * 10));
      else looseBall(s, { x: r(40, 920), y: r(40, 500) }, { x: r(-10, 10), y: r(-10, 10) });
      // Like the AI: pass only from the carrier (a pass without the ball is the human switch).
      const intentsAt = (t: number, st: MatchState) => {
        const acting: Team = t % 2 === 0 ? 'home' : 'away';
        const cpu = new Map<number, Intent>();
        for (const a of s.athletes) {
          const ang = r(0, Math.PI * 2);
          const mag = rng() < 0.15 ? 0 : r(0.3, 1);
          const it: Intent = { move: { x: Math.cos(ang) * mag, y: Math.sin(ang) * mag }, sprint: rng() < 0.3 };
          const roll = rng();
          if (a.team === acting && roll < 0.08) it.action = 'shootOrCheck';
          else if (a.team === acting && roll < 0.14 && st.ball.carrierId === a.id) it.action = 'pass';
          cpu.set(a.id, it);
        }
        return cpu;
      };
      runMirrored(s, intentsAt, 90, `scenario ${scenario}`);
    }
  }, 60_000); // heavy: 60 seeded 90-tick mirror scenarios; avoid load-induced timeouts
});

describe('side fairness: intended human exception', () => {
  it('treats pass-without-ball as a switch only for the human-controlled home athlete', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 100 });
    place(s, 2, { x: 300, y: 300 });
    place(s, 4, { x: 540, y: 140 });
    const m = mirrorState(s);
    m.controlledId.home = KICKOFF_CONTROLLED_ID; // the mirror's human is still a home athlete
    stepMatch(s, { move: { x: 0, y: 0 }, action: 'pass' }, NO_CPU);
    stepMatch(m, IDLE, new Map([[mirrorId(2), { move: { x: 0, y: 0 }, action: 'pass' }]]));
    expect(s.controlledId.home).toBe(4); // home human: switch
    expect(m.ball.carrierId).toBeNull(); // away CPU without the ball: nothing happens
    expect(m.stats.away.passes).toBe(0);
  });
});

describe('side fairness: ties', () => {
  /** Share of 200 seeds in which home wins the tie. */
  function homeShare(run: (seed: number) => Team | null): number {
    let home = 0;
    let decided = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const w = run(seed);
      if (w === null) continue;
      decided += 1;
      if (w === 'home') home += 1;
    }
    expect(decided).toBe(200);
    return home / decided;
  }

  it('gives a mirrored kickoff race to either side about half the time', () => {
    const share = homeShare((seed) => {
      const s = createMatch(preset, { seed });
      const cpu = new Map<number, Intent>([[2, { move: { x: 1, y: 0 } }], [7, { move: { x: -1, y: 0 } }]]);
      for (let t = 0; t < 120 && s.ball.carrierId === null; t += 1) stepBoth(s, cpu);
      return s.ball.carrierId === null ? null : athlete(s, s.ball.carrierId).team;
    });
    expect(share).toBeGreaterThan(0.35);
    expect(share).toBeLessThan(0.65);
  });

  it('resolves a same-tick shot versus check fairly', () => {
    const share = homeShare((seed) => {
      // Alternate which side carries so neither layout favors a team.
      const s = createMatch(preset, { seed });
      park(s);
      const homeCarries = seed % 2 === 0;
      const carrier = homeCarries ? 3 : 8;
      const checker = homeCarries ? 8 : 3;
      const dir = homeCarries ? 1 : -1;
      place(s, carrier, { x: 480, y: 200 }, { x: dir, y: 0 });
      giveBall(s, carrier);
      place(s, checker, { x: 480 - 25 * dir, y: 200 }, { x: dir, y: 0 });
      // The checker stands behind the carrier, facing it.
      stepBoth(s, new Map([
        [carrier, { move: { x: dir, y: 0 }, action: 'shootOrCheck' }],
        [checker, { move: { x: dir, y: 0 }, action: 'shootOrCheck' }],
      ]));
      const shot = s.stats.home.shots + s.stats.away.shots === 1;
      const checked = s.stats.home.checks + s.stats.away.checks === 1;
      expect(shot !== checked).toBe(true);
      const winner = shot ? carrier : checker;
      return athlete(s, winner).team;
    });
    expect(share).toBeGreaterThan(0.35);
    expect(share).toBeLessThan(0.65);
  });

  it('is deterministic for the same seed and tick', () => {
    const run = () => {
      const s = createMatch(preset, { seed: 77 });
      const cpu = new Map<number, Intent>([[2, { move: { x: 1, y: 0 } }], [7, { move: { x: -1, y: 0 } }]]);
      for (let t = 0; t < 120 && s.ball.carrierId === null; t += 1) stepBoth(s, cpu);
      return s.ball.carrierId;
    };
    expect(run()).toBe(run());
  });

  it('keeps team order out of same-team ties (lower ID still settles teammates)', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const s = createMatch(preset, { seed });
      park(s);
      looseBall(s, { x: 500, y: 270 });
      place(s, 4, { x: 510, y: 270 });
      place(s, 3, { x: 490, y: 270 });
      step(s);
      expect(s.ball.carrierId).toBe(3);
    }
  });

  it('spills a dead-level check in a mirror-consistent direction', () => {
    // Carrier on the court's horizontal center line: both sideways spills face the center equally.
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 600, y: MID_Y }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 3, { x: 572, y: MID_Y }, { x: 1, y: 0 });
    runMirrored(s, (t) => new Map([[3, t === 0 ? { move: { x: 0, y: 0 }, action: 'shootOrCheck' } : IDLE]]), 5, 'level spill');
  });
});

describe('hitbox parity', () => {
  it('exports one shared athlete and ball size that match the contact radii', () => {
    expect(ATHLETE_RADIUS).toBe(TUNING.athleteRadius);
    expect(ATHLETE_RADIUS + BALL_RADIUS).toBe(TUNING.pickupRadius);
    expect(HITBOX).toEqual({
      athleteRadius: TUNING.athleteRadius,
      ballRadius: BALL_RADIUS,
      carryOffset: TUNING.carryOffset,
      pickupRadius: TUNING.pickupRadius,
      receiveRadius: TUNING.receiveRadius,
      interceptRadius: TUNING.interceptRadius,
      keeperInterceptRadius: TUNING.keeperInterceptRadius,
      checkRange: TUNING.checkRange,
      checkConeCos: TUNING.checkConeCos,
      knockOffset: TUNING.knockOffset,
    });
    for (const v of Object.values(HITBOX)) expect(typeof v).toBe('number');
  });

  it('keeps every tuning value a single number, never per team, preset or role table', () => {
    for (const [k, v] of Object.entries(TUNING)) expect(typeof v, k).toBe('number');
  });

  it('plays identically whatever the preset or difficulty labels', () => {
    const play = (presetIndex: number, swapDifficulty: boolean) => {
      const s = createMatch(PRESETS[presetIndex]!, {
        seed: 9,
        difficulty: swapDifficulty ? { home: 'legend', away: 'rookie' } : { home: 'rookie', away: 'legend' },
      });
      const rng = createRng(4242);
      for (let t = 0; t < 900 && s.phase !== 'finished'; t += 1) {
        const cpu = new Map<number, Intent>();
        for (const a of s.athletes) {
          const d = { x: s.ball.position.x - a.position.x, y: s.ball.position.y - a.position.y };
          const l = len(d) || 1;
          const it: Intent = { move: { x: d.x / l, y: d.y / l }, sprint: rng() < 0.3 };
          if (rng() < 0.05) it.action = s.ball.carrierId === a.id && rng() < 0.5 ? 'pass' : 'shootOrCheck';
          cpu.set(a.id, it);
        }
        stepBoth(s, cpu);
      }
      const { preset: _p, difficulty: _d, ...rest } = s;
      return rest;
    };
    const base = play(0, false);
    expect(play(1, false)).toEqual(base);
    expect(play(0, true)).toEqual(base);
  });

  it('gives keepers of both teams the same reach and outfielders of both teams the same reach', () => {
    for (const [keeper, field] of [[6, 7], [1, 2]] as const) {
      const off = (TUNING.interceptRadius + TUNING.keeperInterceptRadius) / 2;
      const s = createMatch(preset);
      park(s);
      const towardHomeGoal = keeper === 1;
      const lineX = towardHomeGoal ? 40 : W - 40;
      const vx = towardHomeGoal ? -TUNING.shotSpeed : TUNING.shotSpeed;
      place(s, keeper, { x: lineX, y: MID_Y + off });
      looseBall(s, { x: towardHomeGoal ? 200 : W - 200, y: MID_Y }, { x: vx, y: 0 });
      stepUntil(s, () => s.ball.carrierId !== null || s.phase !== 'playing', 60);
      expect(s.ball.carrierId, `keeper ${keeper}`).toBe(keeper);

      const t = createMatch(preset);
      park(t);
      place(t, field, { x: towardHomeGoal ? 300 : W - 300, y: MID_Y + off });
      looseBall(t, { x: towardHomeGoal ? 400 : W - 400, y: MID_Y }, { x: vx, y: 0 });
      step(t, IDLE, NO_CPU, 15);
      expect(t.ball.carrierId, `field ${field}`).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// Strategy phase 1: first-touch grace on pass receptions

describe('first-touch grace', () => {
  const CHECK: Intent = { move: { x: 0, y: 0 }, action: 'shootOrCheck' };

  /**
   * Home athlete 4 (human-controlled) is about to catch a pass from 2 at (500, 270). Away
   * athlete 8 stands 24 units away facing it, inside check reach and cone, but outside the
   * reception tick's ball path so it cannot intercept.
   */
  function receptionSetup(): MatchState {
    const s = createMatch(preset);
    park(s);
    place(s, 4, { x: 500, y: 270 }, { x: 1, y: 0 });
    place(s, 8, { x: 524, y: 270 }, { x: -1, y: 0 });
    looseBall(s, { x: 488, y: 270 }, { x: 4, y: 0 });
    s.ball.intendedReceiverId = 4;
    return s;
  }

  it('reads its length from the shared config constant', () => {
    expect(TUNING.firstTouchGraceTicks).toBe(FIRST_TOUCH_GRACE_TICKS);
    expect(FIRST_TOUCH_GRACE_TICKS).toBe(20);
  });

  it('starts at 0 for every athlete and clears at kickoff', () => {
    const s = createMatch(preset);
    expect(s.athletes.every((a) => a.graceTicks === 0)).toBe(true);
    athlete(s, 4).graceTicks = 15;
    park(s);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    step(s);
    expect(s.phase).toBe('goal');
    step(s, IDLE, NO_CPU, COURT.goalStoppageTicks);
    expect(s.phase).toBe('playing');
    expect(s.athletes.every((a) => a.graceTicks === 0)).toBe(true);
  });

  it('is granted to the intended receiver when it collects a pass', () => {
    const s = receptionSetup();
    step(s);
    expect(s.ball.carrierId).toBe(4);
    expect(athlete(s, 4).graceTicks).toBe(FIRST_TOUCH_GRACE_TICKS);
    expect(s.stats.home.completedPasses).toBe(1);
    expect(athlete(s, 8).graceTicks).toBe(0);
  });

  it('blocks checks for exactly the grace window, then lets them through', () => {
    const s = receptionSetup();
    step(s); // reception tick
    const cpu = new Map([[8, CHECK]]);
    for (let k = 1; k <= FIRST_TOUCH_GRACE_TICKS; k += 1) {
      step(s, IDLE, cpu);
      expect(s.ball.carrierId, `check at +${k} must fail`).toBe(4);
      expect(athlete(s, 4).recoveryTicks).toBe(0);
      expect(athlete(s, 8).recoveryTicks).toBe(0);
      expect(s.stats.away.checks).toBe(0);
    }
    expect(athlete(s, 4).graceTicks).toBe(0);
    step(s, IDLE, cpu); // first unprotected tick
    expect(s.ball.carrierId).toBeNull();
    expect(s.stats.away.checks).toBe(1);
    expect(athlete(s, 4).recoveryTicks).toBeGreaterThan(0);
  });

  it('a blocked check leaves the ball, the carrier and the stats untouched', () => {
    const s = receptionSetup();
    step(s);
    const before = structuredClone({ ball: s.ball, a4: athlete(s, 4), a8: athlete(s, 8), stats: s.stats });
    const wasMoving = len(athlete(s, 4).velocity);
    step(s, IDLE, new Map([[8, CHECK]]));
    expect(s.ball.carrierId).toBe(before.ball.carrierId);
    expect(s.ball.pickupBlockedId).toBeNull();
    expect(s.stats.away.checks).toBe(before.stats.away.checks);
    expect(s.stats.away.shots).toBe(before.stats.away.shots);
    expect(athlete(s, 4).recoveryTicks).toBe(0);
    expect(len(athlete(s, 4).velocity)).toBeCloseTo(wasMoving, 6);
  });

  it('gives a loose-ball pickup the shorter looseGraceTicks, not the pass-reception window', () => {
    expect(TUNING.looseGraceTicks).toBeGreaterThan(0);
    expect(TUNING.looseGraceTicks).toBeLessThan(FIRST_TOUCH_GRACE_TICKS);
    const s = createMatch(preset);
    park(s);
    place(s, 4, { x: 500, y: 270 }, { x: 1, y: 0 });
    looseBall(s, { x: 490, y: 270 }); // slow, no intended receiver
    step(s);
    expect(s.ball.carrierId).toBe(4);
    expect(athlete(s, 4).graceTicks).toBe(TUNING.looseGraceTicks);
    expect(s.stats.home.completedPasses).toBe(0);
    place(s, 8, { x: 524, y: 270 }, { x: -1, y: 0 });
    const cpu = new Map([[8, CHECK]]);
    for (let k = 1; k <= TUNING.looseGraceTicks; k += 1) {
      step(s, IDLE, cpu);
      expect(s.ball.carrierId, `check at +${k} must fail`).toBe(4);
    }
    step(s, IDLE, cpu);
    expect(s.ball.carrierId).toBeNull();
    expect(s.stats.away.checks).toBe(1);
  });

  it('can be switched off for loose pickups (looseGraceTicks = 0), leaving pass grace alone', () => {
    const t = TUNING as { looseGraceTicks: number };
    const saved = t.looseGraceTicks;
    try {
      t.looseGraceTicks = 0;
      const s = createMatch(preset);
      park(s);
      place(s, 4, { x: 500, y: 270 }, { x: 1, y: 0 });
      looseBall(s, { x: 490, y: 270 });
      step(s);
      expect(athlete(s, 4).graceTicks).toBe(0);
      place(s, 8, { x: 524, y: 270 }, { x: -1, y: 0 });
      step(s, IDLE, new Map([[8, CHECK]]));
      expect(s.ball.carrierId).toBeNull();
      const r = receptionSetup();
      step(r);
      expect(athlete(r, 4).graceTicks).toBe(FIRST_TOUCH_GRACE_TICKS);
    } finally {
      t.looseGraceTicks = saved;
    }
  });

  it('protects a steal: the team that collects a check-knocked ball gets the loose grace', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 3, { x: 476, y: 270 }, { x: 1, y: 0 });
    s.controlledId.home = 3;
    step(s, CHECK);
    expect(s.ball.carrierId).toBeNull();
    for (let t = 0; t < 120 && s.ball.carrierId === null; t += 1) {
      const me = athlete(s, 3).position;
      const d = { x: s.ball.position.x - me.x, y: s.ball.position.y - me.y };
      const l = len(d) || 1;
      step(s, { move: { x: d.x / l, y: d.y / l } });
    }
    expect(s.ball.carrierId).toBe(3);
    expect(athlete(s, 3).graceTicks).toBeGreaterThan(0);
  });

  it('gives an opponent who intercepts a pass only the loose grace', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    place(s, 4, { x: 600, y: 270 });
    place(s, 8, { x: 450, y: 272 });
    step(s, { move: { x: 0, y: 0 }, action: 'pass' });
    stepUntil(s, () => s.ball.carrierId !== null, 120);
    expect(s.ball.carrierId).toBe(8);
    expect(athlete(s, 8).graceTicks).toBeLessThanOrEqual(TUNING.looseGraceTicks);
    expect(athlete(s, 8).graceTicks).toBeLessThan(FIRST_TOUCH_GRACE_TICKS);
    expect(s.stats.home.completedPasses).toBe(0);
  });

  it('is not granted to a keeper that collects a loose or fast shot', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 6, { x: W - 30, y: MID_Y });
    looseBall(s, { x: W - 200, y: MID_Y }, { x: TUNING.shotSpeed, y: 0 });
    stepUntil(s, () => s.ball.carrierId !== null, 60);
    expect(s.ball.carrierId).toBe(6);
    expect(athlete(s, 6).graceTicks).toBe(0);
  });

  it('applies to the human-controlled and CPU receivers alike', () => {
    // CPU receiver (away 9) protected from the human's check.
    const s = createMatch(preset);
    park(s);
    place(s, 9, { x: 500, y: 270 }, { x: -1, y: 0 });
    place(s, 2, { x: 476, y: 270 }, { x: 1, y: 0 });
    s.controlledId.home = 2;
    looseBall(s, { x: 512, y: 270 }, { x: -4, y: 0 });
    s.ball.intendedReceiverId = 9;
    step(s);
    expect(s.ball.carrierId).toBe(9);
    expect(athlete(s, 9).graceTicks).toBe(FIRST_TOUCH_GRACE_TICKS);
    step(s, CHECK);
    expect(s.ball.carrierId).toBe(9);
    expect(s.stats.home.checks).toBe(0);
  });

  it('clears when the receiver releases the ball, so it never lingers on a loose ball', () => {
    for (const action of ['shootOrCheck', 'pass'] as const) {
      const s = receptionSetup();
      place(s, 3, { x: 640, y: 270 });
      place(s, 8, { x: 800, y: 500 }); // out of the way, so nobody collects the release
      step(s);
      expect(athlete(s, 4).graceTicks).toBe(FIRST_TOUCH_GRACE_TICKS);
      step(s, { move: { x: 1, y: 0 }, action });
      expect(s.ball.carrierId, action).toBeNull();
      expect(athlete(s, 4).graceTicks, action).toBe(0);
    }
  });

  it('counts down by one per playing tick', () => {
    const s = receptionSetup();
    step(s);
    step(s, IDLE, NO_CPU, 4);
    expect(athlete(s, 4).graceTicks).toBe(FIRST_TOUCH_GRACE_TICKS - 4);
  });

  it('is mirror-equivalent: reception, blocked checks, and the first unprotected check', () => {
    for (const homeReceives of [true, false]) {
      const s = createMatch(preset);
      park(s);
      const rcv = homeReceives ? 4 : 9;
      const chk = homeReceives ? 8 : 3;
      const dir = homeReceives ? 1 : -1;
      place(s, rcv, { x: 500, y: 270 }, { x: dir, y: 0 });
      place(s, chk, { x: 500 + 24 * dir, y: 270 }, { x: -dir, y: 0 });
      looseBall(s, { x: 500 - 12 * dir, y: 270 }, { x: 4 * dir, y: 0 });
      s.ball.intendedReceiverId = rcv;
      runMirrored(
        s,
        () => new Map([[chk, CHECK]]),
        FIRST_TOUCH_GRACE_TICKS + 5,
        `grace ${homeReceives ? 'home' : 'away'} receives`,
      );
      expect(s.stats[homeReceives ? 'away' : 'home'].checks).toBe(1);
    }
  });
});

describe('rear-cone shielding flag (off by default, not enabled)', () => {
  const CHECK: Intent = { move: { x: 0, y: 0 }, action: 'shootOrCheck' };

  /** Carrier 7 faces -x; checker 3 stands behind it (+x side would be its back, here -x side is front). */
  function rearCheck(): MatchState {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    // Behind the carrier means on its +x side; the home checker faces -x toward it.
    place(s, 3, { x: 524, y: 270 }, { x: -1, y: 0 });
    s.controlledId.home = 3;
    return s;
  }

  it('ships disabled, so checks from behind work exactly as before', () => {
    expect(TUNING.shieldBehindCos).toBeGreaterThan(1);
    const s = rearCheck();
    step(s, CHECK);
    expect(s.ball.carrierId).toBeNull();
    expect(s.stats.home.checks).toBe(1);
  });

  it('when switched on, blocks only checks inside the rear cone', () => {
    const t = TUNING as { shieldBehindCos: number };
    const saved = t.shieldBehindCos;
    try {
      t.shieldBehindCos = 0.866; // rear 30 degrees
      const behind = rearCheck();
      step(behind, CHECK);
      expect(behind.ball.carrierId).toBe(7);
      expect(behind.stats.home.checks).toBe(0);

      const side = createMatch(preset);
      park(side);
      place(side, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
      giveBall(side, 7);
      place(side, 3, { x: 500, y: 296 }, { x: 0, y: -1 }); // directly beside the carrier
      side.controlledId.home = 3;
      step(side, CHECK);
      expect(side.ball.carrierId).toBeNull();
      expect(side.stats.home.checks).toBe(1);
    } finally {
      t.shieldBehindCos = saved;
    }
  });
});

// ---------------------------------------------------------------------------
// Multiplayer readiness: the sim is pure, deterministic and serializable (phase 2)

describe('determinism and serialization', () => {
  /** AI drives both sides, so the run covers real passes, checks, goals and auto-play. */
  function playTicks(s: MatchState, ticks: number): void {
    for (let t = 0; t < ticks && s.phase !== 'finished'; t += 1) {
      const intents = buildCpuIntents(s, { controlHome: true });
      stepMatch(s, intents.get(s.controlledId.home!) ?? IDLE, intents);
    }
  }
  const roundtrip = (s: MatchState): MatchState => JSON.parse(JSON.stringify(s)) as MatchState;

  it('continues identically after a JSON roundtrip at any point of a match', () => {
    for (const cut of [1, 137, 900, 2400, 4800]) {
      const live = createMatch(PRESETS[1]!, { seed: 4242, difficulty: { home: 'allstar', away: 'pro' } });
      playTicks(live, cut);
      const resumed = roundtrip(live);
      expect(hashMatchState(resumed), `hash at cut ${cut}`).toBe(hashMatchState(live));
      for (let block = 0; block < 6; block += 1) {
        playTicks(live, 250);
        playTicks(resumed, 250);
        expect(hashMatchState(resumed), `cut ${cut} block ${block}`).toBe(hashMatchState(live));
      }
      expect(roundtrip(resumed)).toEqual(roundtrip(live));
    }
  });

  it('keeps every number finite so the state survives JSON unchanged', () => {
    const s = createMatch(preset, { seed: 5 });
    for (let t = 0; t < 1500; t += 1) {
      playTicks(s, 1);
      if (t % 50 === 0) {
        const bad: string[] = [];
        const walk = (v: unknown, path: string): void => {
          if (typeof v === 'number' && !Number.isFinite(v)) bad.push(path);
          else if (v === undefined) bad.push(`${path} undefined`);
          else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
        };
        walk(s, 'state');
        expect(bad).toEqual([]);
      }
    }
  });

  it('is a pure function of (state, human intent, cpu intents): no hidden module state', () => {
    // Two matches stepped interleaved must equal the same two matches stepped one after the other.
    const make = (seed: number) => createMatch(PRESETS[seed % 2]!, { seed, difficulty: { home: 'pro', away: 'legend' } });
    const a1 = make(11);
    const b1 = make(12);
    for (let t = 0; t < 600; t += 1) {
      playTicks(a1, 1);
      playTicks(b1, 1);
    }
    const a2 = make(11);
    const b2 = make(12);
    playTicks(b2, 600);
    playTicks(a2, 600);
    expect(hashMatchState(a1)).toBe(hashMatchState(a2));
    expect(hashMatchState(b1)).toBe(hashMatchState(b2));
  });

  it('gives the same result for the same inputs regardless of cpu map insertion order', () => {
    const base = createMatch(preset, { seed: 9 });
    park(base);
    looseBall(base, { x: 500, y: 270 }, { x: -2, y: 1 });
    const entries: [number, Intent][] = base.athletes.map((a) => [
      a.id,
      { move: { x: Math.cos(a.id), y: Math.sin(a.id) }, sprint: a.id % 2 === 0 },
    ]);
    const forward = structuredClone(base);
    const reversed = structuredClone(base);
    for (let t = 0; t < 120; t += 1) {
      stepMatch(forward, IDLE, new Map(entries));
      stepMatch(reversed, IDLE, new Map([...entries].reverse()));
    }
    expect(hashMatchState(reversed)).toBe(hashMatchState(forward));
  });

  it('does not touch its inputs: state clones, intents and the match preset stay intact', () => {
    const s = createMatch(preset, { seed: 3 });
    const frozenPreset = structuredClone(s.preset);
    const human: Intent = { move: { x: 0.6, y: 0.8 }, sprint: true };
    const cpu = new Map<number, Intent>([[7, { move: { x: -1, y: 0 }, action: 'pass' }]]);
    const humanCopy = structuredClone(human);
    const cpuCopy = structuredClone([...cpu]);
    for (let t = 0; t < 200; t += 1) stepMatch(s, human, cpu);
    expect(human).toEqual(humanCopy);
    expect([...cpu]).toEqual(cpuCopy);
    expect(s.preset).toEqual(frozenPreset);
  });
});

describe('cross-engine determinism', () => {
  it('uses only exactly specified arithmetic in the simulation (no hypot, trig, pow, exp, log)', () => {
    // IEEE-754 + - * / and Math.sqrt are exact on every engine; the rest are implementation
    // approximated, so Chrome and Safari could drift apart in the last bit and desync online play.
    const text = matchSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(text).not.toMatch(/Math\.(hypot|sin|cos|tan|atan2?|asin|acos|sinh|cosh|tanh|pow|exp|expm1|log|log1p|log2|log10|cbrt|fround)\b/);
    expect(text).not.toMatch(/\*\*/);
    expect(text).not.toMatch(/Math\.random|Date\.now|new Date|performance\.now/);
  });
});

describe('hashMatchState', () => {
  it('is stable for equal states, whatever the key order, and treats -0 as 0', () => {
    const a = createMatch(preset, { seed: 1 });
    const b = structuredClone(a);
    expect(hashMatchState(a)).toBe(hashMatchState(b));
    expect(hashMatchState(a)).toMatch(/^[0-9a-f]{14}$/);
    const reordered = JSON.parse(JSON.stringify(a), (_k, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).reverse())
        : v,
    ) as MatchState;
    expect(hashMatchState(reordered)).toBe(hashMatchState(a));
    b.athletes[0]!.velocity = { x: -0, y: 0 };
    expect(hashMatchState(b)).toBe(hashMatchState(a));
  });

  it('changes when any part of the state changes', () => {
    const base = createMatch(preset, { seed: 1 });
    const h0 = hashMatchState(base);
    const edits: ((s: MatchState) => void)[] = [
      (s) => (s.athletes[3]!.position.x += 1e-9),
      (s) => (s.athletes[0]!.stamina -= 0.001),
      (s) => (s.athletes[7]!.graceTicks = 3),
      (s) => (s.ball.position.y += 0.5),
      (s) => (s.ball.carrierId = 4),
      (s) => (s.score.away = 1),
      (s) => (s.ticksRemaining -= 1),
      (s) => (s.tick += 1),
      (s) => (s.seed += 1),
      (s) => (s.controlledId.home = 3),
      (s) => (s.stats.home.passes += 1),
      (s) => (s.autoSwitch.home = { candidateId: 3, ticks: 4 }),
      (s) => (s.phase = 'goal'),
    ];
    const seen = new Set<string>([h0]);
    for (const [i, edit] of edits.entries()) {
      const s = structuredClone(base);
      edit(s);
      const h = hashMatchState(s);
      expect(h, `edit ${i}`).not.toBe(h0);
      seen.add(h);
    }
    expect(seen.size).toBe(edits.length + 1);
  });

  it('matches across a JSON roundtrip taken mid-match', () => {
    const s = createMatch(preset, { seed: 21 });
    for (let t = 0; t < 700; t += 1) {
      const intents = buildCpuIntents(s, { controlHome: true });
      stepMatch(s, intents.get(s.controlledId.home!) ?? IDLE, intents);
    }
    expect(hashMatchState(JSON.parse(JSON.stringify(s)) as MatchState)).toBe(hashMatchState(s));
  });
});

// ---------------------------------------------------------------------------
// Phase 2 human feel: reversal turn-assist and auto-switch stickiness

describe('reversal turn-assist', () => {
  function runner(): { s: MatchState; c: Athlete } {
    const s = createMatch(preset);
    park(s);
    const c = place(s, 2, { x: 480, y: 270 });
    looseBall(s, { x: 900, y: 500 });
    return { s, c };
  }
  const ticksUntil = (s: MatchState, move: Vec, done: () => boolean): number => {
    let n = 0;
    while (n < 80) {
      step(s, { move });
      n += 1;
      if (done()) break;
    }
    return n;
  };

  it('reverses from top speed to top speed the other way in about 8 ticks, not 15', () => {
    const { s, c } = runner();
    ticksUntil(s, { x: 1, y: 0 }, () => c.velocity.x >= TUNING.fieldSpeed - 1e-6);
    const n = ticksUntil(s, { x: -1, y: 0 }, () => c.velocity.x <= -TUNING.fieldSpeed + 1e-6);
    expect(n).toBeLessThanOrEqual(9);
    expect(n).toBeGreaterThanOrEqual(7);
  });

  it('keeps accelerating from rest at the plain acceleration rate and stopping at the decel rate', () => {
    const { s, c } = runner();
    const up = ticksUntil(s, { x: 1, y: 0 }, () => c.velocity.x >= TUNING.fieldSpeed - 1e-6);
    expect(up).toBe(Math.ceil(TUNING.fieldSpeed / TUNING.accel));
    const stop = ticksUntil(s, IDLE.move, () => len(c.velocity) < 1e-6);
    expect(stop).toBe(Math.ceil(TUNING.fieldSpeed / TUNING.decel));
  });

  it('cancels the opposing velocity at once and starts accelerating the new way', () => {
    const { s, c } = runner();
    c.velocity = { x: 2, y: 0 };
    step(s, { move: { x: -1, y: 0 } });
    expect(c.velocity.x).toBeCloseTo(-TUNING.accel, 6);
    expect(c.velocity.y).toBeCloseTo(0, 6);
  });

  it('bleeds the sideways part of a turn at decel and leaves non-opposing moves alone', () => {
    const { s, c } = runner();
    c.velocity = { x: 2, y: 1.5 };
    step(s, { move: { x: -1, y: 0 } }); // opposes x; y part bleeds at decel
    expect(c.velocity.x).toBeCloseTo(-TUNING.accel, 6);
    expect(c.velocity.y).toBeCloseTo(1.5 - TUNING.decel, 6);
    const t = runner();
    t.c.velocity = { x: 2, y: 0 };
    step(t.s, { move: { x: 0, y: 1 } }); // sideways: normal acceleration, no assist
    expect(len({ x: t.c.velocity.x - 2, y: t.c.velocity.y })).toBeCloseTo(TUNING.accel, 6);
  });

  it('is a human exception: only a human-driven controlled athlete gets it', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 200 }); // controlled
    place(s, 3, { x: 300, y: 300 }); // CPU teammate
    place(s, 8, { x: 700, y: 300 }); // CPU opponent
    looseBall(s, { x: 300, y: 100 }); // nearest to 2, so auto-switch never moves control
    const run = (move: Vec) => step(s, { move }, new Map([[3, { move }], [8, { move }]]));
    for (let t = 0; t < 40; t += 1) run({ x: 1, y: 0 });
    let human = 0;
    let cpu = 0;
    for (let t = 1; t <= 40; t += 1) {
      run({ x: -1, y: 0 });
      if (human === 0 && athlete(s, 2).velocity.x <= -TUNING.fieldSpeed + 1e-6) human = t;
      if (cpu === 0 && athlete(s, 3).velocity.x <= -TUNING.fieldSpeed + 1e-6) cpu = t;
    }
    expect(human).toBeLessThanOrEqual(9);
    expect(cpu).toBeGreaterThanOrEqual(14);
    expect(athlete(s, 8).velocity.x).toBeCloseTo(athlete(s, 3).velocity.x, 6);
  });

  it('is not given to an AI-driven controlled athlete (spectate): its cpu entry means no human', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 200 });
    looseBall(s, { x: 300, y: 100 });
    const cpu = (move: Vec) => new Map<number, Intent>([[2, { move }]]);
    for (let t = 0; t < 40; t += 1) stepMatch(s, { move: { x: 1, y: 0 } }, cpu({ x: 1, y: 0 }));
    let n = 0;
    while (athlete(s, 2).velocity.x > -TUNING.fieldSpeed + 1e-6 && n < 40) {
      stepMatch(s, { move: { x: -1, y: 0 } }, cpu({ x: -1, y: 0 }));
      n += 1;
    }
    expect(n).toBeGreaterThanOrEqual(14);
  });

  it('is symmetric: a mirrored reversal reverses the same way', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 3, { x: 300, y: 200 });
    place(s, 8, { x: 660, y: 200 });
    looseBall(s, { x: 480, y: 500 });
    runMirrored(
      s,
      (t) => new Map([[3, { move: { x: t < 30 ? 1 : -1, y: 0 }, sprint: t % 7 === 0 }], [8, { move: { x: t < 30 ? -1 : 1, y: 0 }, sprint: t % 7 === 0 }]]),
      60,
      'reversal',
    );
  });
});

describe('auto-switch stickiness', () => {
  /** Ball loose; controlled athlete 2 at `controlledDist`, candidate 3 at `candidateDist` from the ball. */
  function pair(controlledDist: number, candidateDist: number): MatchState {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 600, y: 100 });
    place(s, 2, { x: 600, y: 100 + controlledDist });
    place(s, 3, { x: 600 + candidateDist, y: 100 });
    return s;
  }

  it('ships a margin of at least 25 units and a hysteresis of at least 30 ticks', () => {
    expect(TUNING.autoSwitchMargin).toBeGreaterThanOrEqual(25);
    expect(TUNING.autoSwitchTicks).toBeGreaterThanOrEqual(30);
  });

  it('does not switch to a candidate that is only marginally closer to the ball', () => {
    const s = pair(150, 150 - (TUNING.autoSwitchMargin - 2));
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks * 3);
    expect(s.controlledId.home).toBe(2);
    expect(s.autoSwitch.home).toEqual({ candidateId: null, ticks: 0 });
  });

  it('switches once the candidate is the margin closer and stays there for the hysteresis window', () => {
    const s = pair(150, 150 - TUNING.autoSwitchMargin - 1);
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks - 1);
    expect(s.controlledId.home).toBe(2);
    step(s);
    expect(s.controlledId.home).toBe(3);
  });

  it('restarts the count if the margin is lost before the window ends', () => {
    const s = pair(150, 150 - TUNING.autoSwitchMargin - 5);
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks - 2);
    expect(s.autoSwitch.home.candidateId).toBe(3);
    place(s, 3, { x: 600 + 150 - TUNING.autoSwitchMargin + 3, y: 100 }); // margin lost
    step(s);
    expect(s.autoSwitch.home).toEqual({ candidateId: null, ticks: 0 });
    expect(s.controlledId.home).toBe(2);
  });

  it('still hands control to the athlete holding or about to hold the ball in reach', () => {
    const s = pair(200, 20);
    step(s, IDLE, NO_CPU, TUNING.autoSwitchTicks);
    expect(s.controlledId.home).toBe(3);
  });

  it('keeps the 60-tick manual hold and manual switching untouched', () => {
    expect(TUNING.manualSwitchHoldTicks).toBe(60);
    const s = pair(150, 20);
    step(s, { move: { x: 0, y: 0 }, action: 'switch' });
    expect(s.controlledId.home).toBe(3);
    expect(s.autoSwitch.home.manualHoldTicks).toBe(TUNING.manualSwitchHoldTicks - 1 + 0);
  });
});

describe('difficulty-scaled keeper reach', () => {
  const LEVELS = ['rookie', 'amateur', 'pro', 'allstar', 'legend'] as const;

  it('never shrinks with level, is zero up to pro, and is a plain number table', () => {
    for (let i = 1; i < LEVELS.length; i += 1) {
      expect(KEEPER_REACH_BONUS[LEVELS[i]!]).toBeGreaterThanOrEqual(KEEPER_REACH_BONUS[LEVELS[i - 1]!]);
    }
    expect(KEEPER_REACH_BONUS.pro).toBe(0);
    expect(KEEPER_REACH_BONUS.legend).toBeGreaterThanOrEqual(0);
    for (const v of Object.values(KEEPER_REACH_BONUS)) expect(typeof v).toBe('number');
  });

  /** A fast shot passes `offset` units from the keeper; does it get caught? */
  function saves(team: 'home' | 'away', level: (typeof LEVELS)[number], offset: number): boolean {
    const home = team === 'home';
    const s = createMatch(preset, {
      seed: 1,
      difficulty: home ? { home: level, away: 'rookie' } : { home: 'rookie', away: level },
    });
    park(s);
    const keeperId = home ? 1 : 6;
    place(s, keeperId, { x: home ? 40 : W - 40, y: MID_Y + offset });
    looseBall(s, { x: home ? 200 : W - 200, y: MID_Y }, { x: home ? -TUNING.shotSpeed : TUNING.shotSpeed, y: 0 });
    stepUntil(s, () => s.ball.carrierId !== null || s.phase !== 'playing', 60);
    return s.ball.carrierId === keeperId;
  }

  it('depends only on the keeper team’s own difficulty, identically for home and away', () => {
    const base = TUNING.keeperInterceptRadius;
    for (const team of ['home', 'away'] as const) {
      for (const level of LEVELS) {
        const bonus = KEEPER_REACH_BONUS[level];
        expect(saves(team, level, base + bonus - 1), `${team} ${level} just inside`).toBe(true);
        expect(saves(team, level, base + bonus + 2), `${team} ${level} just outside`).toBe(false);
      }
    }
  });

  it('is symmetric when the two sides play at different levels (legend vs pro, mirrored)', () => {
    const s = createMatch(preset, { seed: 7, difficulty: { home: 'legend', away: 'pro' } });
    park(s);
    place(s, 6, { x: W - 40, y: MID_Y + TUNING.keeperInterceptRadius + 1 }); // pro keeper: just outside
    place(s, 1, { x: 40, y: MID_Y + TUNING.keeperInterceptRadius + 1 }); // legend keeper: just inside its bonus
    looseBall(s, { x: W - 200, y: MID_Y }, { x: TUNING.shotSpeed, y: 0 });
    runMirrored(s, () => new Map(), 40, 'legend vs pro keepers');
    expect(s.score.home).toBe(1); // the pro keeper missed it
  });

  it('does not change the shared body or contact radii', () => {
    expect(HITBOX.keeperInterceptRadius).toBe(TUNING.keeperInterceptRadius);
    expect(HITBOX.athleteRadius).toBe(ATHLETE_RADIUS);
  });
});

// ---------------------------------------------------------------------------
// Multiplayer phase 1: the two-human contract (per-team control slots)

describe('solo golden guard', () => {
  // Hashes recorded on main before the per-team contract, at tick 1 and every 60 ticks:
  // one AI-vs-AI run (spectate path) and one scripted-human run that exercises switching,
  // passing, reversals and sprint (analysis/mp/golden.ts, analysis/mp/golden-main.ts).
  it('plays single-player exactly as main did: identical state hashes every 60 ticks', () => {
    const got = recordGolden();
    expect(Object.keys(got.ai).map(Number)).toEqual(GOLDEN_TICKS);
    expect(Object.keys(got.solo).map(Number)).toEqual(GOLDEN_TICKS);
    for (const t of GOLDEN_TICKS) {
      expect(got.ai[t], `AI-vs-AI at tick ${t}`).toBe(GOLDEN_MAIN.ai[t]);
      expect(got.solo[t], `scripted human at tick ${t}`).toBe(GOLDEN_MAIN.solo[t]);
    }
  }, 60_000);
});

describe('two-human control slots', () => {
  const BOTH = ['home', 'away'] as const;
  const two = (seed = 1) => createMatch(preset, { seed, humans: BOTH });
  const stepH = (s: MatchState, humans: HumanIntents, cpu: ReadonlyMap<number, Intent> = NO_CPU, times = 1) => {
    for (let i = 0; i < times; i += 1) stepMatch(s, humans, cpu);
  };

  it('defaults to a home-only slot and builds one slot per human team', () => {
    expect(createMatch(preset).controlledId).toEqual({ home: KICKOFF_CONTROLLED_ID, away: null });
    expect(two().controlledId).toEqual({ home: 2, away: 7 });
    expect(createMatch(preset, { humans: ['away'] }).controlledId).toEqual({ home: null, away: 7 });
    expect(createMatch(preset, { humans: [] }).controlledId).toEqual({ home: null, away: null });
    expect(athlete(two(), 7).role).toBe('field');
    expect(athlete(two(), 7).spawn).toEqual(mirrorPoint(athlete(two(), 2).spawn));
  });

  it('routes each human intent to its own controlled athlete and ignores cpu entries for them', () => {
    const s = two();
    park(s);
    place(s, 2, { x: 300, y: 200 });
    place(s, 7, { x: 660, y: 340 });
    const h0 = { ...athlete(s, 2).position };
    const a0 = { ...athlete(s, 7).position };
    stepH(s, { home: { move: { x: 0, y: 1 } }, away: { move: { x: 0, y: -1 } } }, new Map([[2, { move: { x: 1, y: 0 } }], [7, { move: { x: 1, y: 0 } }]]));
    expect(athlete(s, 2).position.x).toBeCloseTo(h0.x, 6);
    expect(athlete(s, 2).position.y).toBeCloseTo(h0.y + TUNING.accel, 6);
    expect(athlete(s, 7).position.x).toBeCloseTo(a0.x, 6);
    expect(athlete(s, 7).position.y).toBeCloseTo(a0.y - TUNING.accel, 6);
  });

  it('neutral fill: a slot with an IDLE (or missing) human intent just stands', () => {
    const s = two();
    park(s);
    place(s, 2, { x: 300, y: 270 });
    place(s, 7, { x: 660, y: 270 });
    const before = { h: { ...athlete(s, 2).position }, a: { ...athlete(s, 7).position } };
    stepH(s, { home: IDLE, away: IDLE }, NO_CPU, 30);
    expect(athlete(s, 2).position).toEqual(before.h);
    expect(athlete(s, 7).position).toEqual(before.a);
    const t = two();
    park(t);
    place(t, 7, { x: 660, y: 270 });
    stepH(t, { home: { move: { x: 1, y: 0 } } }, NO_CPU, 30); // away has no entry, no cpu entry: idle
    expect(athlete(t, 7).position).toEqual({ x: 660, y: 270 });
    stepH(t, {}, new Map([[7, { move: { x: -1, y: 0 } }]]), 5); // missing human entry: the cpu map drives it
    expect(athlete(t, 7).position.x).toBeLessThan(660);
  });

  it('a team without a slot ignores a human entry', () => {
    const s = createMatch(preset); // solo: away has no slot
    park(s);
    place(s, 7, { x: 660, y: 270 });
    stepH(s, { away: { move: { x: -1, y: 0 } } }, NO_CPU, 20);
    expect(athlete(s, 7).position).toEqual({ x: 660, y: 270 });
  });

  it('switches control per team: away Space-without-ball and L never touch home', () => {
    const s = two();
    park(s);
    looseBall(s, { x: 700, y: 100 });
    place(s, 7, { x: 600, y: 400 });
    place(s, 9, { x: 740, y: 110 });
    stepH(s, { away: { move: { x: 0, y: 0 }, action: 'pass' }, home: IDLE });
    expect(s.controlledId.away).toBe(9);
    expect(s.controlledId.home).toBe(2);
    expect(s.autoSwitch.away.manualHoldTicks).toBe(TUNING.manualSwitchHoldTicks - 1);
    expect(s.autoSwitch.home.manualHoldTicks ?? 0).toBe(0);
    stepH(s, { home: { move: { x: 0, y: 0 }, action: 'switch' }, away: IDLE });
    expect(s.controlledId.home).not.toBe(2);
    expect(s.controlledId.away).toBe(9);
  });

  it('rejects a switch only for the team holding the ball', () => {
    const s = two();
    park(s);
    giveBall(s, 8); // away outfielder carries
    stepH(s, { away: { move: { x: 0, y: 0 }, action: 'switch' }, home: { move: { x: 0, y: 0 }, action: 'switch' } });
    expect(s.controlledId.away).toBe(7); // refused: away holds the ball
    expect(s.controlledId.home).not.toBe(2); // allowed: home is defending
  });

  it('auto-switches each team independently, with the same margin and window', () => {
    const s = two();
    park(s);
    looseBall(s, { x: 480, y: 270 });
    place(s, 2, { x: 300, y: 450 }); // home controlled far
    place(s, 3, { x: 440, y: 270 }); // home candidate, 40 from the ball
    place(s, 7, { x: 480, y: 80 }); // away controlled far
    place(s, 8, { x: 520, y: 270 }); // away candidate, 40 from the ball
    stepH(s, { home: IDLE, away: IDLE }, NO_CPU, TUNING.autoSwitchTicks - 1);
    expect(s.controlledId).toEqual({ home: 2, away: 7 });
    expect(s.autoSwitch.home.candidateId).toBe(3);
    expect(s.autoSwitch.away.candidateId).toBe(8);
    stepH(s, { home: IDLE, away: IDLE });
    expect(s.controlledId).toEqual({ home: 3, away: 8 });
  });

  it('hands control to the collector of each team, and only on a team with a slot', () => {
    const s = two();
    park(s);
    looseBall(s, { x: 630, y: 200 });
    place(s, 9, { x: 640, y: 200 });
    stepH(s, { home: IDLE, away: IDLE });
    expect(s.ball.carrierId).toBe(9);
    expect(s.controlledId).toEqual({ home: 2, away: 9 });
    const solo = createMatch(preset);
    park(solo);
    looseBall(solo, { x: 630, y: 200 });
    place(solo, 9, { x: 640, y: 200 });
    step(solo);
    expect(solo.ball.carrierId).toBe(9);
    expect(solo.controlledId).toEqual({ home: 2, away: null });
  });

  it('previews the pass target per team, only for the team whose controlled athlete carries', () => {
    const s = two();
    park(s);
    place(s, 7, { x: 700, y: 270 }, { x: -1, y: 0 });
    place(s, 8, { x: 560, y: 270 });
    giveBall(s, 7);
    stepH(s, { home: IDLE, away: IDLE });
    expect(s.passTargetId.away).toBe(8);
    expect(s.passTargetId.home).toBeNull();
    stepH(s, { home: IDLE, away: { move: { x: 0, y: 0 }, action: 'pass' } });
    expect(s.ball.intendedReceiverId).toBe(8);
    expect(s.stats.away.passes).toBe(1);
  });

  it('resets both slots and both auto-switch states at kickoff', () => {
    const s = two();
    park(s);
    s.controlledId = { home: 4, away: 9 };
    s.autoSwitch.home = { candidateId: 3, ticks: 5, manualHoldTicks: 20 };
    s.autoSwitch.away = { candidateId: 8, ticks: 7 };
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    stepH(s, { home: IDLE, away: IDLE });
    stepH(s, { home: IDLE, away: IDLE }, NO_CPU, COURT.goalStoppageTicks);
    expect(s.phase).toBe('playing');
    expect(s.controlledId).toEqual({ home: 2, away: 7 });
    expect(s.autoSwitch).toEqual({ home: { candidateId: null, ticks: 0 }, away: { candidateId: null, ticks: 0 } });
  });

  it('turn-assist reverses a human-driven away athlete in about 8 ticks, like home', () => {
    const run = (cpuEntry: boolean): number => {
      const s = two();
      park(s);
      place(s, 7, { x: 700, y: 200 });
      looseBall(s, { x: 700, y: 20 });
      const cpu = (x: number) => (cpuEntry ? new Map([[7, { move: { x, y: 0 } }]]) : NO_CPU);
      for (let t = 0; t < 40; t += 1) stepH(s, { home: IDLE, away: { move: { x: -1, y: 0 } } }, cpu(-1));
      let n = 0;
      while (athlete(s, 7).velocity.x < TUNING.fieldSpeed - 1e-6 && n < 40) {
        stepH(s, { home: IDLE, away: { move: { x: 1, y: 0 } } }, cpu(1));
        n += 1;
      }
      return n;
    };
    expect(run(false)).toBeLessThanOrEqual(9); // human-driven: assisted
    expect(run(true)).toBeGreaterThanOrEqual(14); // AI-driven (cpu entry): plain physics
  });

  it('aiHumans feeds every slot its own cpu intent, including a mirrored (away-side) slot', () => {
    const cpu = new Map<number, Intent>([[2, { move: { x: 1, y: 0 } }], [7, { move: { x: -1, y: 0 } }]]);
    expect(aiHumans(createMatch(preset), cpu)).toEqual({ home: { move: { x: 1, y: 0 } } });
    expect(aiHumans(two(), cpu)).toEqual({ home: { move: { x: 1, y: 0 } }, away: { move: { x: -1, y: 0 } } });
    expect(Object.keys(aiHumans(createMatch(preset, { humans: [] }), cpu))).toEqual([]);
    const mirrored = mirrorMatch(createMatch(preset)); // solo state mirrored: the slot is on the away side
    expect(aiHumans(mirrored, mirrorIntents(cpu))).toEqual({ away: { move: { x: -1, y: 0 } } });
  });

  it('mirrorHumans swaps teams and reflects the move direction', () => {
    expect(mirrorHumans({ home: { move: { x: 0.6, y: -0.8 }, action: 'pass', sprint: true } })).toEqual({
      away: { move: { x: -0.6, y: -0.8 }, action: 'pass', sprint: true },
    });
  });
});

describe('two humans: mirror equivalence, determinism and serialization', () => {
  const BOTH = ['home', 'away'] as const;

  /** Seeded human intents for both teams; one team acts per tick so action races cannot tie. */
  function humansAt(seed: number, t: number): HumanIntents {
    const r = (k: number) => noiseOf(seed, t, 700 + k);
    const mk = (team: 'home' | 'away', k: number): Intent => {
      const ang = r(k) * Math.PI * 2;
      const mag = r(k + 1) < 0.15 ? 0 : 0.4 + 0.6 * r(k + 2);
      const it: Intent = { move: { x: Math.cos(ang) * mag, y: Math.sin(ang) * mag }, sprint: r(k + 3) < 0.4 };
      const acting = t % 2 === (team === 'home' ? 0 : 1);
      const a = r(k + 4);
      if (acting && a < 0.04) it.action = 'switch';
      else if (acting && a < 0.12) it.action = 'pass';
      else if (acting && a < 0.2) it.action = 'shootOrCheck';
      return it;
    };
    return { home: mk('home', 0), away: mk('away', 10) };
  }
  const noiseOf = (seed: number, t: number, k: number) => createRng((seed * 7919 + t * 104729 + k * 1299709) >>> 0)();

  /** Plays two humans plus the AI for everyone else (the AI also fills the human slots, ignored). */
  function play(s: MatchState, seed: number, ticks: number, from = 0): void {
    for (let t = from; t < from + ticks && s.phase !== 'finished'; t += 1) {
      stepMatch(s, humansAt(seed, t), buildCpuIntents(s, { controlHome: true }));
    }
  }

  it('is mirror-equivalent with two humans (random intents, 40 scenarios)', () => {
    for (let scenario = 0; scenario < 40; scenario += 1) {
      const s = createMatch(PRESETS[scenario % 2]!, { seed: scenario + 1, humans: BOTH });
      // Start from a lopsided position: perfectly symmetric kickoffs create exact same-tick ties,
      // which the seeded coin settles fairly but not mirror-equivariantly (documented exception).
      const rng = createRng(1000 + scenario);
      const r = (lo: number, hi: number) => lo + (hi - lo) * rng();
      for (const a of s.athletes) {
        a.position =
          a.role === 'keeper'
            ? { x: a.team === 'home' ? r(15, 95) : r(865, 945), y: r(170, 370) }
            : { x: r(20, 940), y: r(20, 520) };
        const ang = r(0, Math.PI * 2);
        a.facing = { x: Math.cos(ang), y: Math.sin(ang) };
      }
      looseBall(s, { x: r(60, 900), y: r(60, 480) }, { x: r(-6, 6), y: r(-6, 6) });
      const m = mirrorState(s);
      for (let t = 0; t < 120; t += 1) {
        const humans = humansAt(scenario, t);
        const cpu = buildCpuIntents(s, { controlHome: true });
        stepMatch(s, humans, cpu);
        stepMatch(m, mirrorHumans(humans), mirrorIntents(cpu));
        expectMirrored(s, m, `two humans scenario ${scenario} tick ${t}`);
      }
    }
  }, 60_000);

  it('repeats exactly: same setup, seed and human intents give the same match', () => {
    const run = () => {
      const s = createMatch(preset, { seed: 5, humans: BOTH, difficulty: { home: 'pro', away: 'pro' } });
      play(s, 5, 2400);
      return hashMatchState(s);
    };
    expect(run()).toBe(run());
  });

  it('continues identically after a JSON round-trip with two humans', () => {
    const live = createMatch(preset, { seed: 9, humans: BOTH, difficulty: { home: 'pro', away: 'allstar' } });
    play(live, 9, 1100);
    const resumed = JSON.parse(JSON.stringify(live)) as MatchState;
    expect(hashMatchState(resumed)).toBe(hashMatchState(live));
    for (let block = 0; block < 4; block += 1) {
      play(live, 9, 300, 1100 + block * 300);
      play(resumed, 9, 300, 1100 + block * 300);
      expect(hashMatchState(resumed), `block ${block}`).toBe(hashMatchState(live));
    }
  });

  it('a neutral-filled (AFK) player changes the match but keeps it deterministic', () => {
    const run = (afk: boolean) => {
      const s = createMatch(preset, { seed: 2, humans: BOTH });
      for (let t = 0; t < 1500; t += 1) {
        const h = humansAt(2, t);
        stepMatch(s, afk ? { home: h.home, away: { move: { x: 0, y: 0 } } } : h, buildCpuIntents(s, { controlHome: true }));
      }
      return hashMatchState(s);
    };
    expect(run(true)).toBe(run(true));
    expect(run(true)).not.toBe(run(false));
  });

  it('a state with no humans still steps (headless AI-only) and stays finite', () => {
    const s = createMatch(preset, { seed: 3, humans: [] });
    for (let t = 0; t < 600; t += 1) stepMatch(s, {}, buildCpuIntents(s, { controlHome: true }));
    expect(Number.isFinite(s.ball.position.x)).toBe(true);
    expect(s.controlledId).toEqual({ home: null, away: null });
  });
});

// ---------------------------------------------------------------------------
// Tick-tagged events in state, for confirmed-tick cues (multiplayer rollback)

describe('match events', () => {
  const BOTH = ['home', 'away'] as const;

  /** Plays AI-vs-AI and harvests each tick's events as a rollback client would. */
  function playHarvest(s: MatchState, ticks: number, log: MatchEvent[] = []): MatchEvent[] {
    for (let t = 0; t < ticks && s.phase !== 'finished'; t += 1) {
      const before = s.tick;
      const cpu = buildCpuIntents(s, { controlHome: true });
      stepMatch(s, aiHumans(s, cpu), cpu);
      log.push(...eventsBetween(s, before, s.tick));
    }
    return log;
  }

  it('does not change behaviour: the hash ignores events, and a state without them plays on identically', () => {
    const a = createMatch(preset, { seed: 31, humans: BOTH, difficulty: { home: 'pro', away: 'allstar' } });
    const b = createMatch(preset, { seed: 31, humans: BOTH, difficulty: { home: 'pro', away: 'allstar' } });
    for (let t = 0; t < 2400; t += 1) {
      const cpu = buildCpuIntents(a, { controlHome: true });
      stepMatch(a, aiHumans(a, cpu), cpu);
      const cpuB = buildCpuIntents(b, { controlHome: true });
      stepMatch(b, aiHumans(b, cpuB), cpuB);
      b.events.length = 0; // wipe the cue log every tick: play must not depend on it
      if (t % 300 === 0) expect(hashMatchState(b)).toBe(hashMatchState(a));
    }
    expect(hashMatchState(b)).toBe(hashMatchState(a));
    expect(a.events.length).toBeGreaterThanOrEqual(0);
    const withCue = structuredClone(a);
    withCue.events.push({ type: 'goal', tick: a.tick, team: 'home', athleteId: null, x: 1, y: 2 });
    expect(hashMatchState(withCue)).toBe(hashMatchState(a));
  });

  it('puts each event on the tick it happens, in tick order', () => {
    const s = createMatch(preset, { seed: 4 });
    const log: MatchEvent[] = [];
    for (let t = 0; t < 1500; t += 1) {
      const before = s.tick;
      const cpu = buildCpuIntents(s, { controlHome: true });
      stepMatch(s, aiHumans(s, cpu), cpu);
      for (const e of eventsBetween(s, before, s.tick)) expect(e.tick).toBe(s.tick);
      log.push(...eventsBetween(s, before, s.tick));
    }
    for (let i = 1; i < log.length; i += 1) expect(log[i]!.tick).toBeGreaterThanOrEqual(log[i - 1]!.tick);
    expect(log.length).toBeGreaterThan(20);
  });

  it('agrees with the sim’s own counters over full matches (shots, passes, receives, checks, goals)', () => {
    for (const seed of [1, 2, 3]) {
      const s = createMatch(PRESETS[seed % 2]!, { seed, humans: BOTH, difficulty: { home: 'pro', away: 'pro' } });
      const log = playHarvest(s, 20000);
      expect(s.phase).toBe('finished');
      const count = (type: MatchEvent['type'], team?: Team) =>
        log.filter((e) => e.type === type && (team === undefined || e.team === team)).length;
      for (const team of ['home', 'away'] as const) {
        expect(count('shot', team), `${seed} shots ${team}`).toBe(s.stats[team].shots);
        expect(count('pass', team), `${seed} passes ${team}`).toBe(s.stats[team].passes);
        expect(count('receive', team), `${seed} receives ${team}`).toBe(s.stats[team].completedPasses);
        expect(count('check', team), `${seed} checks ${team}`).toBe(s.stats[team].checks);
        expect(count('goal', team), `${seed} goals ${team}`).toBe(s.score[team]);
      }
      expect(count('fullTime')).toBe(1);
      expect(log[log.length - 1]!.type).toBe('fullTime');
      expect(log[log.length - 1]!.score).toEqual(s.score);
      const finalTickGoal = log.some((e, i) => e.type === 'goal' && log[i + 1]?.type === 'fullTime');
      expect(count('kickoff')).toBe(s.score.home + s.score.away - (finalTickGoal ? 1 : 0));
    }
  }, 60_000);

  it('stays bounded: only the last EVENT_WINDOW_TICKS ticks are kept, over a full match', () => {
    const s = createMatch(preset, { seed: 6, humans: BOTH });
    let maxLen = 0;
    let totalEmitted = 0;
    for (let t = 0; t < 5400 && s.phase !== 'finished'; t += 1) {
      const before = s.tick;
      const cpu = buildCpuIntents(s, { controlHome: true });
      stepMatch(s, aiHumans(s, cpu), cpu);
      totalEmitted += eventsBetween(s, before, s.tick).length;
      maxLen = Math.max(maxLen, s.events.length);
      if (s.events.length > 0) expect(s.events[0]!.tick).toBeGreaterThan(s.tick - EVENT_WINDOW_TICKS);
    }
    expect(totalEmitted).toBeGreaterThan(100);
    expect(maxLen).toBeLessThan(totalEmitted / 4);
    expect(JSON.stringify(s.events).length).toBeLessThan(8_000);
  });

  it('eventsBetween is (from, to]: the last shown tick is excluded, the confirmed tick included', () => {
    const s = createMatch(preset);
    s.events = [
      { tick: 10, type: 'shot', team: 'home', athleteId: 2, x: 1, y: 1, clearance: false },
      { tick: 11, type: 'goal', team: 'home', athleteId: null, x: 2, y: 2, score: { home: 1, away: 0 } },
      { tick: 14, type: 'kickoff', team: null, athleteId: null, x: 3, y: 3 },
    ];
    expect(eventsBetween(s, 10, 11).map((e) => e.tick)).toEqual([11]);
    expect(eventsBetween(s, 9, 14).map((e) => e.tick)).toEqual([10, 11, 14]);
    expect(eventsBetween(s, 11, 13)).toEqual([]);
    expect(eventsBetween(s, 14, 20)).toEqual([]);
  });

  it('goal: carries the running score and ball position, then kickoff after the stoppage', () => {
    const s = createMatch(preset, { humans: BOTH });
    park(s);
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    stepMatch(s, { home: IDLE, away: IDLE }, NO_CPU);
    expect(eventsBetween(s, 0, 1)).toEqual([
      { type: 'goal', tick: 1, team: 'home', athleteId: null, x: expect.any(Number), y: expect.any(Number), score: { home: 1, away: 0 } },
    ]);
    const after: MatchEvent[] = [];
    for (let t = 0; t < COURT.goalStoppageTicks; t += 1) {
      const before = s.tick;
      stepMatch(s, { home: IDLE, away: IDLE }, NO_CPU);
      after.push(...eventsBetween(s, before, s.tick));
    }
    expect(after).toEqual([{ type: 'kickoff', tick: 1 + COURT.goalStoppageTicks, team: null, athleteId: null, x: W / 2, y: H / 2 }]);
  });

  it('carried goal names the carrier; a goal on the final tick is followed by fullTime', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 3, { x: W - TUNING.athleteRadius - 1, y: MID_Y }, { x: 1, y: 0 });
    giveBall(s, 3);
    s.ball.position = { x: W - 1, y: MID_Y };
    s.ticksRemaining = 1;
    stepMatch(s, { move: { x: 1, y: 0 } }, NO_CPU);
    const out = eventsBetween(s, 0, s.tick);
    expect(out.map((e) => e.type)).toEqual(['goal', 'fullTime']);
    expect(out[0]!.athleteId).toBe(3);
    expect(out[1]!.score).toEqual({ home: 1, away: 0 });
  });

  it('shot (with the keeper clearance flag), pass and receive', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 2, { x: 300, y: 270 }, { x: 1, y: 0 });
    giveBall(s, 2);
    place(s, 4, { x: 420, y: 270 });
    stepMatch(s, { home: { move: { x: 0, y: 0 }, action: 'pass' } }, NO_CPU);
    expect(eventsBetween(s, 0, 1)).toEqual([
      { type: 'pass', tick: 1, team: 'home', athleteId: 2, x: expect.any(Number), y: 270, otherId: 4 },
    ]);
    const rest: MatchEvent[] = [];
    for (let t = 0; t < 60 && s.ball.carrierId === null; t += 1) {
      const before = s.tick;
      step(s);
      rest.push(...eventsBetween(s, before, s.tick));
    }
    expect(rest).toEqual([
      { type: 'receive', tick: s.tick, team: 'home', athleteId: 4, x: expect.any(Number), y: expect.any(Number) },
    ]);

    const k = createMatch(preset);
    park(k);
    place(k, 6, { x: W - 40, y: MID_Y }, { x: -1, y: 0 });
    giveBall(k, 6);
    stepMatch(k, {}, new Map([[6, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }]]));
    expect(eventsBetween(k, 0, 1)).toEqual([
      { type: 'shot', tick: 1, team: 'away', athleteId: 6, x: expect.any(Number), y: expect.any(Number), clearance: true },
    ]);
    const f = createMatch(preset);
    park(f);
    place(f, 2, { x: 400, y: 270 }, { x: 1, y: 0 });
    giveBall(f, 2);
    stepMatch(f, { home: { move: { x: 0, y: 0 }, action: 'shootOrCheck' } }, NO_CPU);
    expect(eventsBetween(f, 0, 1)).toEqual([
      { type: 'shot', tick: 1, team: 'home', athleteId: 2, x: expect.any(Number), y: expect.any(Number), clearance: false },
    ]);
  });

  it('check: only a successful check emits, and not one blocked by first-touch grace', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 7, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 7);
    place(s, 3, { x: 476, y: 270 }, { x: 1, y: 0 });
    s.controlledId.home = 3;
    const CHECKING = { home: { move: { x: 0, y: 0 }, action: 'shootOrCheck' as const } };
    athlete(s, 7).graceTicks = 5;
    stepMatch(s, CHECKING, NO_CPU);
    expect(s.events).toEqual([]); // blocked
    place(s, 3, { x: 560, y: 270 }); // out of reach
    stepMatch(s, CHECKING, NO_CPU);
    expect(s.events).toEqual([]); // missed
    athlete(s, 7).graceTicks = 0;
    place(s, 3, { x: 476, y: 270 }, { x: 1, y: 0 });
    stepMatch(s, CHECKING, NO_CPU);
    expect(s.events).toEqual([
      { type: 'check', tick: s.tick, team: 'home', athleteId: 3, otherId: 7, x: expect.any(Number), y: expect.any(Number) },
    ]);
  });

  it('snapshot/restore keeps events, and re-simulating from a save point reproduces them exactly', () => {
    const live = createMatch(preset, { seed: 8, humans: BOTH, difficulty: { home: 'pro', away: 'pro' } });
    playHarvest(live, 900);
    const saved = structuredClone(live); // the rollback save point
    expect(saved.events).toEqual(live.events);
    const first = playHarvest(live, 600);
    const replay = structuredClone(saved);
    const again = playHarvest(replay, 600);
    expect(again).toEqual(first);
    expect(replay.events).toEqual(live.events);
    expect(hashMatchState(replay)).toBe(hashMatchState(live));
    expect(first.length).toBeGreaterThan(5);
    // A JSON round trip keeps them too.
    const revived = JSON.parse(JSON.stringify(saved)) as MatchState;
    expect(revived.events).toEqual(saved.events);
    expect(playHarvest(revived, 600)).toEqual(first);
  });

  it('is mirror-equivariant (teams swap, ids and x reflect) while the mirrored runs agree', () => {
    const round = (_k: string, v: unknown) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 + 0 : v);
    const canon = (list: readonly MatchEvent[]) => list.map((e) => JSON.stringify(e, round)).sort();
    let comparedEvents = 0;
    let longRuns = 0;
    for (let scenario = 0; scenario < 30; scenario += 1) {
      const s = createMatch(PRESETS[scenario % 2]!, { seed: scenario + 1, humans: BOTH });
      // Lopsided start: symmetric kickoffs tie on the coin (documented exception).
      const rng = createRng(500 + scenario);
      const r = (lo: number, hi: number) => lo + (hi - lo) * rng();
      for (const a of s.athletes) {
        a.position =
          a.role === 'keeper'
            ? { x: a.team === 'home' ? r(15, 95) : r(865, 945), y: r(170, 370) }
            : { x: r(20, 940), y: r(20, 520) };
      }
      looseBall(s, { x: r(60, 900), y: r(60, 480) }, { x: r(-6, 6), y: r(-6, 6) });
      const m = mirrorState(s);
      let agreeTicks = 0;
      for (let t = 0; t < 300; t += 1) {
        const before = s.tick;
        const cpu = buildCpuIntents(s, { controlHome: true });
        stepMatch(s, aiHumans(s, cpu), cpu);
        const mc = mirrorIntents(cpu);
        stepMatch(m, aiHumans(m, mc), mc);
        // Compare only while the two runs still agree: an exact same-tick tie is settled by the
        // seeded coin fairly but not mirror-equivariantly, and the runs then legitimately differ.
        try {
          expectMirrored(s, m, 'events');
        } catch {
          break;
        }
        agreeTicks += 1;
        const mine = eventsBetween(s, before, s.tick);
        // Order inside one tick follows the seeded team coin, so compare as sets.
        expect(canon(eventsBetween(m, before, m.tick)), `scenario ${scenario} tick ${t}`).toEqual(canon(mine.map(mirrorEvent)));
        comparedEvents += mine.length;
      }
      if (agreeTicks >= 100) longRuns += 1;
    }
    expect(comparedEvents).toBeGreaterThan(50);
    expect(longRuns).toBeGreaterThanOrEqual(20);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Defensive switch targeting and keeper control: human seats only

describe('defensive switch targeting (human seat)', () => {
  const SW: Intent = { move: { x: 0, y: 0 }, action: 'switch' };
  const stepH = (s: MatchState, human: Intent = IDLE, n = 1) => {
    for (let i = 0; i < n; i += 1) stepMatch(s, human, NO_CPU); // no cpu entry => a human seat
  };

  /**
   * Away counter: carrier 8 runs at the home goal from (500, y). Home (defending x=0) has the
   * controlled 2 far away, 5 NEAR the ball but behind the run (upfield), 3 goal-side on the line.
   */
  function counter(flankY: number): MatchState {
    const s = createMatch(preset);
    park(s);
    place(s, 8, { x: 500, y: flankY }, { x: -1, y: 0 });
    giveBall(s, 8);
    athlete(s, 8).velocity = { x: -2.8, y: 0 };
    place(s, 2, { x: 800, y: 270 }); // controlled, far
    place(s, 5, { x: 560, y: flankY < 270 ? flankY + 40 : flankY - 40 }); // nearest the ball, but behind it
    place(s, 3, { x: 300, y: flankY < 270 ? flankY + 60 : flankY - 60 }); // goal-side of the carrier
    place(s, 4, { x: 700, y: 270 });
    return s;
  }
  const distBall = (s: MatchState, id: number) => length(sub(athlete(s, id).position, s.ball.position));
  const length = (v: Vec) => Math.hypot(v.x, v.y);
  const sub = (a: Vec, b: Vec): Vec => ({ x: a.x - b.x, y: a.y - b.y });

  it('picks the goal-side defender, not the one nearest the ball, on a counter from either flank', () => {
    for (const flankY of [90, 450]) {
      const s = counter(flankY);
      expect(distBall(s, 5)).toBeLessThan(distBall(s, 3)); // the trap: 5 is nearer
      stepH(s, SW);
      expect(s.controlledId.home, `flank ${flankY}`).toBe(3);
    }
  });

  it('never selects the keeper, even when it is the best placed', () => {
    const s = counter(270);
    place(s, 1, { x: 200, y: 270 }); // keeper right on the run line and nearest the goal
    for (let i = 0; i < 6; i += 1) {
      stepH(s, SW);
      expect(athlete(s, s.controlledId.home!).role).toBe('field');
    }
  });

  it('in a 2v1 break the threat is the carrier: the best defender covers the carrier, not the runner', () => {
    const s = counter(270);
    place(s, 9, { x: 480, y: 330 }, { x: -1, y: 0 }); // second attacker running alongside
    stepH(s, SW);
    expect(s.controlledId.home).toBe(3);
  });

  it('cycles down the ranking on repeated presses, without ping-ponging between two athletes', () => {
    const s = counter(270);
    const picks: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      stepH(s, SW);
      picks.push(s.controlledId.home!);
    }
    expect(new Set(picks).size).toBe(3); // three presses, three different defenders
    expect(picks[0]).toBe(3);
    expect(picks).not.toContain(1);
  });

  it('presses after the manual hold has expired start again from the best defender', () => {
    const s = counter(270);
    stepH(s, SW);
    stepH(s, SW);
    stepH(s, IDLE, TUNING.manualSwitchHoldTicks + 5);
    stepH(s, SW);
    expect(s.controlledId.home).toBe(3);
  });

  it('falls back to nearest-to-ball when we hold the ball (refused) or the ball is loose in a neutral spot', () => {
    const own = counter(270);
    giveBall(own, 5);
    stepH(own, SW);
    expect(own.controlledId.home).toBe(2); // refused while home holds the ball

    const loose = createMatch(preset);
    park(loose);
    looseBall(loose, { x: 500, y: 270 });
    place(loose, 2, { x: 800, y: 270 });
    place(loose, 5, { x: 520, y: 300 }); // nearest
    place(loose, 3, { x: 300, y: 270 });
    stepH(loose, SW);
    expect(loose.controlledId.home).toBe(5);
  });

  it('treats a fast loose ball heading to our goal as the threat', () => {
    const s = createMatch(preset);
    park(s);
    looseBall(s, { x: 500, y: 270 }, { x: -TUNING.shotSpeed, y: 0 });
    place(s, 2, { x: 800, y: 270 });
    place(s, 5, { x: 520, y: 200 }); // nearest the ball but off the line and behind it
    place(s, 3, { x: 250, y: 262 }); // on the line, goal-side
    stepH(s, SW);
    expect(s.controlledId.home).toBe(3);
  });

  it('auto-switches to the best defender after the defensive window when the controlled one is beaten, and respects the manual hold', () => {
    const s = counter(270);
    stepH(s, IDLE, TUNING.defendSwitchTicks - 1);
    expect(s.controlledId.home).toBe(2);
    stepH(s);
    expect(s.controlledId.home).toBe(3);

    const hold = counter(270);
    stepH(hold, { move: { x: 0, y: 0 }, action: 'switch' }); // manual pick (3), opens the hold
    place(hold, 3, { x: 700, y: 100 }); // now badly placed
    stepH(hold, IDLE, TUNING.manualSwitchHoldTicks - 5);
    expect(hold.controlledId.home).toBe(3); // the manual hold keeps it
  });

  it('does not auto-switch between two defenders who can both cut the run off', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 8, { x: 500, y: 270 }, { x: -1, y: 0 });
    giveBall(s, 8);
    athlete(s, 8).velocity = { x: -2.8, y: 0 };
    place(s, 2, { x: 330, y: 330 }); // controlled, comfortably able to intercept
    place(s, 3, { x: 300, y: 270 }); // slightly better placed, but not needed
    stepH(s, IDLE, TUNING.defendSwitchTicks * 3);
    expect(s.controlledId.home).toBe(2);
  });

  it('keeps the old nearest-to-ball rule for an AI-driven slot (spectate): no behaviour change', () => {
    const s = counter(270);
    const cpu = new Map<number, Intent>([[2, IDLE]]); // a cpu entry for the controlled athlete = AI seat
    for (let t = 0; t < TUNING.autoSwitchTicks; t += 1) stepMatch(s, IDLE, cpu);
    expect(s.controlledId.home).toBe(5); // nearest to the ball, as before
  });

  it('is symmetric for the away seat (mirrored counter picks the mirrored defender)', () => {
    const s = counter(90);
    const m = mirrorState(s);
    stepMatch(s, { home: SW, away: IDLE }, NO_CPU);
    stepMatch(m, { away: SW, home: IDLE }, NO_CPU);
    expect(m.controlledId.away).toBe(mirrorId(s.controlledId.home!));
    expect(s.controlledId.home).toBe(3);
  });
});

describe('keeper control (human seat)', () => {
  const stepH = (s: MatchState, human: Intent = IDLE, n = 1, cpu: ReadonlyMap<number, Intent> = NO_CPU) => {
    for (let i = 0; i < n; i += 1) stepMatch(s, human, cpu);
  };
  const KEEPER_AIM = (x: number, y: number): Intent => ({ move: { x, y } });

  /** Home keeper 1 stands in its box; a slow loose ball sits at its feet. */
  function keeperCatch(): MatchState {
    const s = createMatch(preset);
    park(s);
    place(s, 1, { x: 60, y: 270 }, { x: 1, y: 0 });
    looseBall(s, { x: 70, y: 270 });
    place(s, 4, { x: 300, y: 200 });
    place(s, 5, { x: 250, y: 340 });
    s.controlledId.home = 2;
    place(s, 2, { x: 500, y: 480 }); // far from the keeper's aim cone
    return s;
  }

  it('hands control to the keeper when a human-side keeper gains possession', () => {
    const s = keeperCatch();
    stepH(s);
    expect(s.ball.carrierId).toBe(1);
    expect(s.controlledId.home).toBe(1);
    expect(athlete(s, 1).holdTicks).toBeGreaterThan(0);
    expect(athlete(s, 1).holdTicks).toBeLessThanOrEqual(TUNING.keeperHoldTicks);
  });

  it('does the same for a fast shot saved by the keeper', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 1, { x: 40, y: 270 }, { x: 1, y: 0 });
    place(s, 2, { x: 500, y: 100 });
    looseBall(s, { x: 220, y: 270 }, { x: -TUNING.shotSpeed, y: 0 });
    for (let t = 0; t < 40 && s.ball.carrierId === null; t += 1) stepH(s);
    expect(s.ball.carrierId).toBe(1);
    expect(s.controlledId.home).toBe(1);
  });

  it('works for the away keeper on the away seat, independently of home', () => {
    const s = createMatch(preset, { humans: ['home', 'away'] });
    park(s);
    place(s, 6, { x: W - 60, y: 270 }, { x: -1, y: 0 });
    looseBall(s, { x: W - 70, y: 270 });
    place(s, 7, { x: 600, y: 100 });
    stepMatch(s, { home: IDLE, away: IDLE }, NO_CPU);
    expect(s.controlledId.away).toBe(6);
    expect(s.controlledId.home).toBe(2); // home untouched
  });

  it('leaves control alone for an AI-driven slot (spectate) and for a team without a slot', () => {
    const s = keeperCatch();
    stepMatch(s, IDLE, new Map([[2, IDLE]])); // cpu entry for the controlled athlete: AI seat
    expect(s.ball.carrierId).toBe(1);
    expect(s.controlledId.home).toBe(2);
    const t = createMatch(preset); // solo: the away keeper has no slot
    park(t);
    place(t, 6, { x: W - 60, y: 270 }, { x: -1, y: 0 });
    looseBall(t, { x: W - 70, y: 270 });
    stepH(t);
    expect(t.controlledId.away).toBeNull();
  });

  it('keeps the keeper inside the penalty area at keeper speed, ignoring sprint', () => {
    const s = keeperCatch();
    stepH(s);
    for (let t = 0; t < 120; t += 1) stepMatch(s, { move: { x: 1, y: 1 }, sprint: true }, NO_CPU);
    const k = athlete(s, 1);
    expect(k.position.x).toBeLessThanOrEqual(TUNING.keeperBoxDepth);
    expect(k.position.y).toBeLessThanOrEqual(GOAL_BOTTOM + TUNING.keeperBoxMargin);
    expect(Math.hypot(k.velocity.x, k.velocity.y)).toBeLessThanOrEqual(TUNING.keeperSpeed + 1e-9);
    for (let t = 0; t < 120; t += 1) stepMatch(s, { move: { x: -1, y: -1 }, sprint: true }, NO_CPU);
    expect(athlete(s, 1).position.x).toBeGreaterThanOrEqual(TUNING.athleteRadius);
    expect(athlete(s, 1).position.y).toBeGreaterThanOrEqual(GOAL_TOP - TUNING.keeperBoxMargin);
  });

  it('a pass goes to the aimed teammate and control follows the ball to the receiver at once', () => {
    const s = keeperCatch();
    stepH(s);
    stepMatch(s, { move: { x: 0.9, y: -0.4 }, action: 'pass' }, NO_CPU);
    expect(s.ball.carrierId).toBeNull();
    expect(s.ball.intendedReceiverId).toBe(4);
    expect(s.controlledId.home).toBe(4);
    expect(athlete(s, 1).holdTicks).toBe(0);
  });

  it('shoot/shootOrCheck is a long clearance upfield aimed by the move keys, never into our own net', () => {
    const s = keeperCatch();
    stepH(s);
    stepMatch(s, { move: { x: 1, y: -0.6 }, action: 'shootOrCheck' }, NO_CPU);
    expect(s.ball.velocity.x).toBeGreaterThan(0);
    expect(s.ball.velocity.y).toBeLessThan(0);
    expect(Math.hypot(s.ball.velocity.x, s.ball.velocity.y)).toBeGreaterThan(TUNING.clearanceSpeed * 0.9);
    expect(s.controlledId.home).not.toBe(1);
    expect(athlete(s, s.controlledId.home!).role).toBe('field');

    const back = keeperCatch();
    stepH(back);
    stepMatch(back, { move: { x: -1, y: 0 }, action: 'shootOrCheck' }, NO_CPU); // aimed at our own goal
    expect(back.ball.velocity.x).toBeGreaterThan(0); // clamped upfield
    expect(back.score.away).toBe(0);
  });

  it('mirrors for the away seat: the clearance goes upfield (towards x = 0) and control hands back', () => {
    const s = createMatch(preset, { humans: ['home', 'away'] });
    park(s);
    place(s, 6, { x: W - 60, y: 270 }, { x: -1, y: 0 });
    looseBall(s, { x: W - 70, y: 270 });
    place(s, 7, { x: 600, y: 100 });
    stepMatch(s, { home: IDLE, away: IDLE }, NO_CPU);
    stepMatch(s, { home: IDLE, away: { move: { x: 1, y: 0 }, action: 'shootOrCheck' } }, NO_CPU);
    expect(s.ball.velocity.x).toBeLessThan(0);
    expect(athlete(s, s.controlledId.away!).role).toBe('field');
  });

  it('releases on timeout: control returns to an outfielder and the AI keeper then clears the ball', () => {
    const s = keeperCatch();
    stepH(s);
    stepH(s, IDLE, TUNING.keeperHoldTicks - 3);
    expect(s.controlledId.home).toBe(1); // still held
    stepH(s, IDLE, 5);
    expect(athlete(s, s.controlledId.home!).role).toBe('field'); // control handed back
    // From here the AI plays the keeper (the human seat no longer includes it): play never stalls.
    let released = false;
    for (let t = 0; t < 120 && !released; t += 1) {
      stepMatch(s, IDLE, buildCpuIntents(s));
      released = s.ball.carrierId !== 1;
    }
    expect(released).toBe(true);
  });

  it('hands control back when the keeper is checked or loses the ball', () => {
    const s = keeperCatch();
    stepH(s);
    place(s, 7, { x: 96, y: 270 }, { x: -1, y: 0 });
    s.controlledId.home = 1;
    const cpu = new Map<number, Intent>([[7, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }]]);
    stepH(s, IDLE, 1, cpu);
    expect(s.ball.carrierId).not.toBe(1);
    expect(athlete(s, s.controlledId.home!).role).toBe('field');
  });

  it('the keeper is never chosen by a manual or automatic switch', () => {
    const s = createMatch(preset);
    park(s);
    place(s, 1, { x: 60, y: 270 });
    looseBall(s, { x: 70, y: 270 });
    place(s, 2, { x: 600, y: 270 });
    place(s, 3, { x: 700, y: 270 });
    for (let t = 0; t < 200; t += 1) {
      stepH(s, t % 40 === 0 ? { move: { x: 0, y: 0 }, action: 'switch' } : IDLE);
      if (s.ball.carrierId === 1) break; // the keeper picks it up: only then may it be controlled
      expect(s.controlledId.home).not.toBe(1);
    }
  });

  it('resets the hold at kickoff', () => {
    const s = keeperCatch();
    stepH(s);
    s.ball.carrierId = 1;
    athlete(s, 1).holdTicks = 100;
    looseBall(s, { x: W - 4, y: MID_Y }, { x: 6, y: 0 });
    stepH(s);
    stepH(s, IDLE, COURT.goalStoppageTicks);
    expect(athlete(s, 1).holdTicks).toBe(0);
    expect(s.controlledId.home).toBe(2);
  });
});
