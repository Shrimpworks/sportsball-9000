import { describe, expect, it } from 'vitest';
import { COURT, MATCH_TICKS, PRESETS } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { MatchState, Team } from '../game/types';
import { ShotReader, type Reaction } from './reactions';

const match = (seed = 9) => createMatch(PRESETS[0]!, { seed, humans: [] });
const read = (reader: ShotReader, state: MatchState) => reader.update({ scene: 'match', state });
const half = MATCH_TICKS / 2;

it('calls halfway once on a clock crossing, including skipped frames and rematch', () => {
  const reader = new ShotReader();
  for (const seed of [1, 2]) {
    const s = match();
    s.seed = seed;
    // Stoppages advance tick without advancing the playing clock.
    s.tick = half + 54;
    s.ticksRemaining = half + 1;
    expect(read(reader, s)).toBeUndefined();
    s.tick += 2;
    s.ticksRemaining -= 2;
    expect(read(reader, s)).toBe('halfway');
    expect(read(reader, s)).toBeUndefined();
    s.tick -= 2;
    s.ticksRemaining += 2;
    expect(read(reader, s)).toBeUndefined();
    s.tick += 3;
    s.ticksRemaining -= 3;
    expect(read(reader, s)).toBeUndefined();
  }
});

it('waits for goal music, drops a stale crossing, and never replays one after pause', () => {
  for (const reason of ['music', 'stale', 'pause']) {
    let ready = false;
    const reader = new ShotReader({ react: () => ready, stopReaction() {} });
    const s = match();
    s.ticksRemaining = half + 1;
    read(reader, s);
    s.phase = 'goal';
    s.tick++;
    s.ticksRemaining--;
    expect(read(reader, s)).toBeUndefined();
    s.phase = 'playing';
    for (let i = 0; i < (reason === 'stale' ? 121 : 60); i++) {
      s.tick++;
      s.ticksRemaining--;
      expect(read(reader, s)).toBeUndefined();
    }
    if (reason === 'pause') reader.update({ scene: 'paused', state: s });
    ready = true;
    s.tick++;
    s.ticksRemaining--;
    expect(read(reader, s)).toBe(reason === 'music' ? 'halfway' : undefined);
  }
});

function tackle(team: Team, speed: number, protectedCarrier = false, reader = new ShotReader(), tick = 0, seed?: number) {
  const s = match(seed);
  const checker = s.athletes.find((a) => a.team === team && a.role === 'field')!;
  const victim = s.athletes.find((a) => a.team !== team && a.role === 'field')!;
  const dir = team === 'home' ? 1 : -1;
  checker.position = { x: 480 - dir * 16, y: 270 };
  victim.position = { x: 480 + dir * 16, y: 270 };
  checker.velocity = { x: dir * speed / 2, y: 0 };
  victim.velocity = { x: -dir * speed / 2, y: 0 };
  victim.graceTicks = protectedCarrier ? 6 : 0;
  s.ball.carrierId = victim.id;
  s.tick = tick;
  read(reader, s);
  stepMatch(s, {}, new Map([
    // Face the victim even if inertia is carrying the checker away.
    [checker.id, { move: { x: dir * Math.abs(speed) / 6.4, y: 0 }, action: 'shootOrCheck' }],
    [victim.id, { move: { x: -dir * speed / 5.6, y: 0 } }],
  ]));
  expect(s.events.some((e) => e.type === 'check')).toBe(!protectedCarrier);
  const call = read(reader, s);
  expect(read(reader, s)).toBeUndefined();
  return call;
}

function advance(team: Team, { turnover = true, start = 400, ticks = 80, end = 640, lane = 120,
  cover = 1, forward = true, paused = false, remaining = 4800, reader = new ShotReader(), tick = 0 } = {}) {
  const s = match();
  s.tick = tick;
  const x = (depth: number) => team === 'home' ? depth : COURT.width - depth;
  const runner = s.athletes.find((a) => a.team === team && a.role === 'field')!;
  const opponents = s.athletes.filter((a) => a.team !== team && a.role === 'field');
  opponents.forEach((a, i) => { a.position.x = x(i < cover ? 800 : 350); });
  s.ball.carrierId = turnover ? opponents.at(-1)!.id : runner.id;
  s.ticksRemaining = remaining;
  read(reader, s);
  const calls: Reaction[] = [];
  s.ball.carrierId = runner.id;
  for (let i = 0; i <= ticks; i++) {
    s.tick++;
    s.ticksRemaining--;
    runner.position = { x: x(start + (end - start) * i / ticks), y: 270 + lane };
    runner.velocity.x = (team === 'home' ? 1 : -1) * (forward ? 3 : -3);
    if (paused && i === 10) reader.update({ scene: 'paused', state: s });
    const call = read(reader, s);
    if (call) calls.push(call);
  }
  return calls;
}

describe.each(['home', 'away'] as const)('commentary for %s', (team) => {
  it('requires a successful check and at least 1.5 units/tick of closing speed', () => {
    expect(tackle(team, 3.2)).toBe('tackle');
    expect(tackle(team, 1.5)).toBe('tackle');
    expect(tackle(team, 1.49)).toBeUndefined();
    expect(tackle(team, 0)).toBeUndefined();
    expect(tackle(team, -4)).toBeUndefined();
    expect(tackle(team, 5, true)).toBeUndefined();
  });

  it('ignores a glancing check even when the carrier is running fast across the contact line', () => {
    const s = match();
    const checker = s.athletes.find((a) => a.team === team && a.role === 'field')!;
    const runner = s.athletes.find((a) => a.team !== team && a.role === 'field')!;
    const dir = team === 'home' ? 1 : -1;
    checker.position = { x: 480 - dir * 31, y: 270 };
    runner.position = { x: 480, y: 270 };
    runner.velocity = { x: 0, y: 2.8 };
    s.ball.carrierId = runner.id;
    const reader = new ShotReader();
    read(reader, s);
    stepMatch(s, {}, new Map([
      [checker.id, { move: { x: dir, y: 0 }, action: 'shootOrCheck' }],
      [runner.id, { move: { x: 0, y: 1 } }],
    ]));
    expect(s.events.at(-1)?.type).toBe('check');
    expect(read(reader, s)).toBeUndefined();
  });

  it('requires a fast break after a change of possession, with thin cover', () => {
    expect(advance(team)).toEqual(['counter']);
    expect(advance(team, { start: 280, ticks: 120 })).toEqual(['counter']);
    for (const opts of [
      { turnover: false }, { ticks: 90 }, { start: 280, ticks: 121 }, { start: 401 },
      { start: 490, end: 750 }, { end: 639 }, { lane: 121 }, { cover: 2 },
      { forward: false }, { paused: true }, { remaining: 670 },
    ]) expect(advance(team, opts), JSON.stringify(opts)).toEqual([]);
  });
});

it('spaces tackles by 15 seconds without silencing a genuine counter after contact', () => {
  const reader = new ShotReader();
  expect(tackle('home', 2, false, reader)).toBe('tackle');
  expect(advance('home', { reader, tick: 2 })).toEqual(['counter']);
  for (const gap of [899, 900]) {
    const fresh = new ShotReader();
    expect(tackle('home', 2, false, fresh)).toBe('tackle');
    const idle = match();
    for (idle.tick = 2; idle.tick < gap; idle.tick++) read(fresh, idle);
    expect(tackle('away', 2, false, fresh, gap)).toBe(gap === 899 ? undefined : 'tackle');
  }
});

it.each([878, 899, 900])('keeps tackle spacing across a discontinuity at a gap of %i ticks', gap => {
  const reader = new ShotReader();
  expect(tackle('home', 2, false, reader, 916)).toBe('tackle');
  reader.update({ scene: 'reconnecting' });
  const state = match();
  state.tick = 1059;
  reader.update({ scene: 'match', state, discontinuity: true });
  state.tick = 915 + gap;
  read(reader, state);
  expect(tackle('away', 2, false, reader, 916 + gap)).toBe(gap < 900 ? undefined : 'tackle');
});

it('keeps the one-second voice spacing for a fresh halfway crossing after reconnect', () => {
  const reader = new ShotReader();
  expect(tackle('home', 2, false, reader)).toBe('tackle');
  const state = match();
  state.tick = 59;
  state.ticksRemaining = half + 1;
  reader.update({ scene: 'match', state, discontinuity: true });
  state.tick++;
  state.ticksRemaining--;
  expect(read(reader, state)).toBeUndefined();
  state.tick++;
  state.ticksRemaining--;
  expect(read(reader, state)).toBe('halfway');
});

it('clears cooldowns on a new seed or rematch, even with an early discontinuity', () => {
  for (const restart of ['seed', 'lobby']) {
    const reader = new ShotReader();
    expect(tackle('home', 2, false, reader)).toBe('tackle');
    const state = match();
    if (restart === 'seed') state.seed++;
    else reader.update({ scene: 'lobby' });
    reader.update({ scene: 'match', state, discontinuity: true });
    expect(tackle('home', 2, false, reader, 2, state.seed)).toBe('tackle');
  }
});

it('discards a deferred halfway call and does not announce a crossing skipped by reconnect', () => {
  for (const pending of [false, true]) {
    let ready = false;
    const reader = new ShotReader({ react: () => ready, stopReaction() {} });
    const state = match();
    state.ticksRemaining = half + 1;
    read(reader, state);
    state.ticksRemaining = half;
    if (pending) {
      state.tick++;
      read(reader, state);
    }
    ready = true;
    state.tick++;
    expect(reader.update({ scene: 'match', state, discontinuity: true })).toBeUndefined();
    state.tick++;
    expect(read(reader, state)).toBeUndefined();
  }
});

it('retains the shared counter cooldown but forgets pre-gap possession', () => {
  const reader = new ShotReader();
  expect(advance('home', { reader })).toEqual(['counter']);
  const state = match();
  state.tick = 90;
  reader.update({ scene: 'match', state, discontinuity: true });
  expect(advance('home', { reader, tick: 91 })).toEqual([]);

  const fresh = new ShotReader();
  state.ball.carrierId = state.athletes.find(a => a.team === 'away')!.id;
  read(fresh, state);
  state.tick++;
  fresh.update({ scene: 'match', state, discontinuity: true });
  expect(advance('home', { reader: fresh, tick: 92, turnover: false })).toEqual([]);
});
