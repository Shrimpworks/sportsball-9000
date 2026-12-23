import { describe, expect, it } from 'vitest';
import { COURT, GOAL_BOTTOM, GOAL_TOP, PRESETS } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { MatchState, Team } from '../game/types';
import { ShotReader, type Reaction } from './reactions';

function attempt(team: Team, y: number, blocker?: 'keeper' | 'field' | 'mate', distance = 215, slope = 0) {
  const s = createMatch(PRESETS[0]!, { seed: 37 });
  const dir = team === 'home' ? 1 : -1;
  const line = dir === 1 ? COURT.width : 0;
  const shooter = s.athletes.find((a) => a.team === team && a.role === 'field')!;
  // Keep idle defenders clear of the shot even after keeper-box clamping.
  for (const a of s.athletes) a.position.y = y > COURT.height / 2 ? 20 : COURT.height - 20;
  shooter.position = { x: line - dir * distance, y: y - slope * distance };
  const length = Math.hypot(1, slope);
  shooter.facing = { x: dir / length, y: slope / length };
  s.ball.carrierId = shooter.id;
  if (blocker) {
    const target = s.athletes.find((a) => a.id !== shooter.id && (a.team === team) === (blocker === 'mate') &&
      a.role === (blocker === 'keeper' ? 'keeper' : 'field'))!;
    target.position = { x: line - dir * 65, y };
  }
  stepMatch(s, {}, new Map([[shooter.id, { move: { x: 0, y: 0 }, action: 'shootOrCheck' }]]));
  expect(s.events.at(-1)?.type).toBe('shot');
  return s;
}

function follow(s: MatchState, reader = new ShotReader()) {
  const calls: Reaction[] = [];
  for (let i = 0; i < 38; i++) {
    const view = { scene: 'match' as const, state: s };
    const call = reader.update(view);
    if (call) calls.push(call);
    expect(reader.update(view)).toBeUndefined();
    stepMatch(s, {}, new Map());
  }
  return calls;
}

describe.each(['home', 'away'] as const)('shot reactions for %s', (team) => {
  it('waits for the rebound or opposing catch, once per shot', () => {
    expect(follow(attempt(team, GOAL_TOP - 9))).toEqual(['miss']);
    expect(follow(attempt(team, GOAL_TOP + 14, 'keeper'))).toEqual(['block']);
    expect(follow(attempt(team, 270, 'field'))).toEqual(['block']);
  });

  it('rejects a goal, wide shot, long attempt, off-target catch and friendly touch', () => {
    const goal = attempt(team, 270);
    expect(follow(goal)).toEqual([]);
    expect(goal.score[team]).toBe(1);
    expect(follow(attempt(team, GOAL_TOP - 60))).toEqual([]);
    expect(follow(attempt(team, GOAL_TOP - 4, undefined, 345))).toEqual([]);
    expect(follow(attempt(team, 270, 'keeper'))).toEqual([]);
    expect(follow(attempt(team, GOAL_TOP - 4, 'keeper'))).toEqual([]);
    expect(follow(attempt(team, 270, 'mate'))).toEqual([]);
  });
});

it('requires shot evidence and speed, no clearance, pass or ordinary rebound', () => {
  for (const reason of ['loose', 'pass', 'clearance', 'slow']) {
    const s = attempt('home', GOAL_TOP - 24);
    if (reason === 'loose') s.events.length = 0;
    if (reason === 'pass') s.events[0]!.type = 'pass';
    if (reason === 'clearance') s.events[0]!.clearance = true;
    if (reason === 'slow') s.ball.velocity.x = 9;
    expect(follow(s)).toEqual([]);
  }
});

it('discards paused or unconfirmed flight and enforces cooldown, reset and rematch', () => {
  const reader = new ShotReader();
  const s = attempt('home', GOAL_TOP + 14, 'keeper');
  reader.update({ scene: 'match', state: s });
  reader.update({ scene: 'paused', state: s });
  expect(follow(s, reader)).toEqual([]);
  const predicted = attempt('home', GOAL_TOP - 5);
  reader.update({ scene: 'match', state: predicted, confirmedTick: 0 });
  expect(follow(predicted, reader)).toEqual([]);
  reader.reset();
  expect(follow(attempt('home', 270, 'field'), reader)).toEqual(['block']);
  const next = attempt('away', GOAL_TOP - 5);
  next.tick = next.events[0]!.tick = 40;
  expect(follow(next, reader)).toEqual([]);
  const replay = attempt('away', GOAL_TOP - 5);
  replay.seed++;
  expect(follow(replay, reader)).toEqual(['miss']);
});

describe.each(['home', 'away'] as const)('dangerous outcomes for %s', (team) => {
  describe.each([[GOAL_TOP, -1], [GOAL_BOTTOM, 1]] as const)('end wall at post %i', (post, outward) => {
    it.each([0, 6, 12, 24, 29.99, 30])('calls once at %s units from the post', (distance) => {
      expect(follow(attempt(team, post + outward * distance))).toEqual(['miss']);
    });

    it('ignores a rebound just outside the zone and a catch before the wall', () => {
      expect(follow(attempt(team, post + outward * 30.01))).toEqual([]);
      expect(follow(attempt(team, post + outward * 24, 'keeper'))).toEqual([]);
    });

    it.each([1, 3, 6])('uses the oblique contact point across a %i-tick gap', (gap) => {
      for (const inside of [true, false]) {
        const edge = post + outward * 30;
        const slope = outward * (inside ? 0.4 : -0.4);
        const s = attempt(team, edge + outward * (inside ? 0 : 0.01), undefined, 215, slope);
        const reader = new ShotReader();
        const view = { scene: 'match' as const, state: s };
        const dir = team === 'home' ? 1 : -1;
        while (dir * s.ball.velocity.x > 0) {
          expect(reader.update(view)).toBeUndefined();
          stepMatch(s, {}, new Map());
        }
        expect(dir * s.ball.velocity.x).toBeLessThan(0);
        for (let i = 1; i < gap; i++) stepMatch(s, {}, new Map());
        // The sampled center is on the opposite side of the boundary from the hit.
        expect((s.ball.position.y - edge) * outward > 0).toBe(inside);
        expect(reader.update(view)).toBe(inside ? 'miss' : undefined);
        expect(follow(s, reader)).toEqual([]);
      }
    });
  });

  it('waits through a side-wall bank for the actual end-wall hit', () => {
    // From y=26, the original line would cross at -219. The bank redirects
    // the shot to y=175.2, inside the top zone. The first bounce alone is silent.
    const s = attempt(team, -219, undefined, 196, -1.25);
    const reader = new ShotReader();
    const view = { scene: 'match' as const, state: s };
    expect(s.ball.velocity.y).toBeLessThan(0);
    expect(reader.update(view)).toBeUndefined();
    stepMatch(s, {}, new Map());
    expect(s.ball.velocity.y).toBeGreaterThan(0);
    expect(reader.update(view)).toBeUndefined();
    expect(follow(s, reader)).toEqual(['miss']);
  });

  it.each(['stale', 'predicted'])('discards a %s wall hit without replay', (reason) => {
    const s = attempt(team, GOAL_BOTTOM + 24);
    const reader = new ShotReader();
    const view = { scene: 'match' as const, state: s };
    const dir = team === 'home' ? 1 : -1;
    while (dir * s.ball.velocity.x > 0) {
      expect(reader.update(view)).toBeUndefined();
      stepMatch(s, {}, new Map());
    }
    if (reason === 'stale') {
      for (let i = 0; i < 6; i++) stepMatch(s, {}, new Map());
      expect(reader.update(view)).toBeUndefined();
    } else {
      expect(reader.update({ ...view, confirmedTick: s.tick - 1 })).toBeUndefined();
    }
    expect(follow(s, reader)).toEqual([]);
  });

  it('recognizes a moving save outside initial reach but ignores a waiting keeper on the same line', () => {
    const y = GOAL_TOP + 35;
    expect(follow(attempt(team, y, 'keeper'))).toEqual([]);
    const s = attempt(team, y, 'keeper');
    const keeper = s.athletes.find((a) => a.team !== team && a.role === 'keeper')!;
    keeper.position.y += 28;
    const reader = new ShotReader();
    const calls = [];
    for (let i = 0; i < 22; i++) {
      const call = reader.update({ scene: 'match', state: s });
      if (call) calls.push(call);
      stepMatch(s, {}, new Map([[keeper.id, { move: { x: 0, y: -1 } }]]));
    }
    expect(calls).toEqual(['block']);
  });

  it.each(['pass', 'shootOrCheck'] as const)('sees a keeper catch between frames before an immediate %s', (action) => {
    const s = attempt(team, GOAL_TOP + 10, 'keeper');
    const reader = new ShotReader();
    for (let i = 0; i < 24 && s.ball.carrierId === null; i++) {
      expect(reader.update({ scene: 'match', state: s })).toBeUndefined();
      stepMatch(s, {}, new Map());
    }
    const keeper = s.ball.carrierId!;
    expect(keeper).not.toBeNull();
    stepMatch(s, {}, new Map([[keeper, { move: { x: 0, y: 0 }, action }]]));
    expect(s.events.at(-1)?.tick).toBe(s.tick);
    expect(reader.update({ scene: 'match', state: s })).toBe('block');
    expect(follow(s, reader)).toEqual([]);
    expect(follow(s)).toEqual([]);
  });
});

// Use the same simulated flight twice, shifting only the game clock.
function timedMiss(reader: ShotReader, start: number, remaining = 2000) {
  const s = attempt('home', GOAL_TOP - 5);
  s.tick = s.events[0]!.tick = start;
  s.ticksRemaining = remaining;
  for (let i = 0; i < 25; i++) {
    if (reader.update({ scene: 'match', state: s })) return s.tick;
    stepMatch(s, {}, new Map());
  }
}

it('measures six seconds between outcomes even when the second release is inside cooldown', () => {
  for (const delta of [359, 360]) {
    const reader = new ShotReader();
    const first = timedMiss(reader, 1)!;
    expect(first).toBeGreaterThan(1);
    const idle = createMatch(PRESETS[0]!, { seed: 37 });
    for (idle.tick = first + 1; idle.tick <= delta; idle.tick++) reader.update({ scene: 'match', state: idle });
    expect(timedMiss(reader, 1 + delta)).toBe(delta === 359 ? undefined : first + delta);
  }
});

it('keeps the shot cooldown but discards flights and events on the reconnect baseline', () => {
  const reader = new ShotReader();
  expect(timedMiss(reader, 1)).toBeDefined();
  const state = createMatch(PRESETS[0]!, { seed: 37 });
  state.tick = 100;
  reader.update({ scene: 'match', state, discontinuity: true });
  expect(timedMiss(reader, 101)).toBeUndefined();

  for (const inFlight of [false, true]) {
    const fresh = new ShotReader();
    const shot = attempt('home', GOAL_TOP - 5);
    if (inFlight) {
      fresh.update({ scene: 'match', state: shot });
      stepMatch(shot, {}, new Map());
    }
    fresh.update({ scene: 'match', state: shot, discontinuity: true });
    expect(follow(shot, fresh)).toEqual([]);
  }
});

it('does not spend cooldown on a suppressed reaction and interrupts it on a fresh shot', () => {
  let attempts = 0;
  let stops = 0;
  const reader = new ShotReader({ react: () => ++attempts > 1, stopReaction: () => stops++ });
  expect(timedMiss(reader, 1)).toBeUndefined();
  const played = timedMiss(reader, 26)!;
  expect(played).toBeGreaterThan(26);
  expect(timedMiss(reader, played + 1)).toBeUndefined();
  expect(stops).toBe(3);
  expect(attempts).toBe(2);
});

it.each([0, 600])('leaves a full phrase before the cue at %i remaining ticks', (cue) => {
  const impact = timedMiss(new ShotReader(), 1)!;
  expect(timedMiss(new ShotReader(), 1, cue + 48 + impact - 1)).toBeUndefined();
  expect(timedMiss(new ShotReader(), 1, cue + 49 + impact - 1)).toBe(impact);
});

it('a fresh shot interrupts halfway and still earns a near-goal call', () => {
  let stops = 0;
  const reader = new ShotReader({ react: () => true, stopReaction: () => stops++ });
  const s = createMatch(PRESETS[0]!, { seed: 37 });
  s.ticksRemaining = 2701;
  reader.update({ scene: 'match', state: s });
  s.tick++;
  s.ticksRemaining--;
  expect(reader.update({ scene: 'match', state: s })).toBe('halfway');
  expect(timedMiss(reader, 2, 2699)).toBeGreaterThan(2);
  expect(stops).toBe(1);
});
