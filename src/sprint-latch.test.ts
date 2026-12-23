// @vitest-environment jsdom
// Scripted input sequence through the real keyboard layer and the real simulation, the way the
// solo driver (session.ts stepOnce) wires them: sample() -> stepMatch -> report the controlled
// athlete back to the input layer. Playtest report: "sprinted, passed, and the guy I passed to
// was still sprinting". The sprint latch belongs to one run by one athlete: when control moves
// to another athlete the latch must not carry over without a fresh Shift press.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PRESETS } from './game/config';
import { createMatch, stepMatch, TUNING } from './game/match';
import type { Athlete, MatchState } from './game/types';
import { mountInput, type InputHandle } from './input';

const TICK_MS = 1000 / 60;
const NO_CPU = new Map();

let input: InputHandle;
const clock = { t: 1000 };
const key = (type: 'keydown' | 'keyup', code: string) =>
  window.dispatchEvent(new KeyboardEvent(type, { code, cancelable: true, bubbles: true, shiftKey: code.startsWith('Shift') }));
const down = (code: string) => key('keydown', code);
const up = (code: string) => key('keyup', code);
const tapShift = () => {
  down('ShiftLeft');
  clock.t += 80;
  up('ShiftLeft');
};
const athlete = (s: MatchState, id: number): Athlete => s.athletes.find((a) => a.id === id)!;
const speed = (a: Athlete) => Math.hypot(a.velocity.x, a.velocity.y);

/** One driver tick, mirroring session.ts stepOnce (play mode, no CPU so nothing else moves). */
function tick(s: MatchState): void {
  stepMatch(s, input.sample(), NO_CPU);
  const me = s.athletes.find((a) => a.id === s.controlledId.home);
  if (me) input.noteControlled(me.id, me.stamina);
  clock.t += TICK_MS;
}

/** Home 2 carries on the left, home 3 waits upfield on the same line, everyone else far away. */
function setup(): MatchState {
  const s = createMatch(PRESETS[0]!);
  for (const a of s.athletes) {
    if (a.role === 'field') a.position = a.team === 'home' ? { x: 120, y: 500 } : { x: 840, y: 40 };
  }
  athlete(s, 2).position = { x: 260, y: 200 };
  athlete(s, 3).position = { x: 480, y: 200 };
  athlete(s, 4).position = { x: 120, y: 470 };
  athlete(s, 5).position = { x: 150, y: 500 };
  s.ball.carrierId = 2;
  s.ball.position = { x: 260 + TUNING.carryOffset, y: 200 };
  s.controlledId.home = 2;
  return s;
}

beforeEach(() => {
  clock.t = 1000;
  input = mountInput(window, { now: () => clock.t });
  input.setPlaying(true);
});
afterEach(() => input.destroy());

describe('sprint latch across a change of controlled athlete', () => {
  it('a latched sprint ends when a pass hands control to the receiver', () => {
    const s = setup();
    down('KeyD');
    tapShift();
    for (let i = 0; i < 30; i++) tick(s);
    expect(input.sprintLatched()).toBe(true);
    expect(speed(athlete(s, 2))).toBeGreaterThan(TUNING.carrierSpeed + 0.1); // the carrier sprints

    down('Space'); // pass to the teammate ahead, keep holding D the whole time
    up('Space');
    let n = 0;
    while (s.controlledId.home !== 3 && n++ < 120) tick(s);
    expect(s.controlledId.home).toBe(3); // auto-switch to the receiver

    const receiver = athlete(s, 3);
    const stamina = receiver.stamina;
    for (let i = 0; i < 40; i++) tick(s);
    // No Shift press since the pass: the receiver runs at normal speed and keeps its stamina.
    expect(input.sprintLatched()).toBe(false);
    expect(speed(receiver)).toBeLessThanOrEqual(TUNING.carrierSpeed + 1e-9);
    expect(receiver.stamina).toBeGreaterThanOrEqual(stamina);
  });

  it('a fresh tap after the switch latches sprint again for the new athlete', () => {
    const s = setup();
    down('KeyD');
    tapShift();
    for (let i = 0; i < 10; i++) tick(s);
    down('Space');
    up('Space');
    let n = 0;
    while (s.controlledId.home !== 3 && n++ < 120) tick(s);
    expect(s.controlledId.home).toBe(3);
    tapShift();
    for (let i = 0; i < 40; i++) tick(s);
    expect(input.sprintLatched()).toBe(true);
    expect(speed(athlete(s, 3))).toBeGreaterThan(TUNING.carrierSpeed + 0.1);
  });

  it('holding Shift through the pass keeps sprinting (only the latch is per athlete)', () => {
    const s = setup();
    down('KeyD');
    down('ShiftLeft');
    clock.t += 400; // a hold, not a tap
    for (let i = 0; i < 10; i++) tick(s);
    down('Space');
    up('Space');
    let n = 0;
    while (s.controlledId.home !== 3 && n++ < 120) tick(s);
    expect(s.controlledId.home).toBe(3);
    for (let i = 0; i < 40; i++) tick(s);
    expect(speed(athlete(s, 3))).toBeGreaterThan(TUNING.carrierSpeed + 0.1);
    up('ShiftLeft');
  });

  it('a latched sprint ends on a manual switch (L) while defending', () => {
    const s = setup();
    s.ball.carrierId = 7; // an opponent carries, far from home 2
    s.ball.position = { ...athlete(s, 7).position };
    down('KeyD');
    tapShift();
    for (let i = 0; i < 20; i++) tick(s);
    expect(speed(athlete(s, 2))).toBeGreaterThan(TUNING.fieldSpeed + 0.1);
    down('KeyL');
    up('KeyL');
    tick(s);
    const now = s.controlledId.home!;
    expect(now).not.toBe(2);
    for (let i = 0; i < 40; i++) tick(s);
    expect(input.sprintLatched()).toBe(false);
    expect(speed(athlete(s, now))).toBeLessThanOrEqual(TUNING.fieldSpeed + 1e-9);
  });

  it('the latch survives ticks where the same athlete stays in control', () => {
    const s = setup();
    down('KeyD');
    tapShift();
    for (let i = 0; i < 60; i++) tick(s);
    expect(s.controlledId.home).toBe(2);
    expect(input.sprintLatched()).toBe(true);
  });
});
