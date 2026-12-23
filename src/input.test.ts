// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTROL_LEGEND } from './game/config';
import { ACTION_KEYS, mountInput, SPRINT_LATCH_GRACE_MS, SPRINT_TAP_MS, type InputHandle } from './input';

let input: InputHandle;

const key = (type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent(type, { code, cancelable: true, bubbles: true, ...init });
  window.dispatchEvent(e);
  return e;
};
const down = (code: string, init?: KeyboardEventInit) => key('keydown', code, init);
const up = (code: string) => key('keyup', code);

beforeEach(() => {
  input = mountInput(window);
  input.setPlaying(true);
});
afterEach(() => input.destroy());

describe('movement', () => {
  it('maps WASD and arrows to unit directions', () => {
    const cases: [string, { x: number; y: number }][] = [
      ['KeyW', { x: 0, y: -1 }],
      ['ArrowUp', { x: 0, y: -1 }],
      ['KeyS', { x: 0, y: 1 }],
      ['ArrowDown', { x: 0, y: 1 }],
      ['KeyA', { x: -1, y: 0 }],
      ['ArrowLeft', { x: -1, y: 0 }],
      ['KeyD', { x: 1, y: 0 }],
      ['ArrowRight', { x: 1, y: 0 }],
    ];
    for (const [code, move] of cases) {
      down(code);
      expect(input.sample().move, code).toEqual(move);
      up(code);
      expect(input.sample().move, `${code} released`).toEqual({ x: 0, y: 0 });
    }
  });

  it('normalizes diagonals and cancels opposites', () => {
    down('KeyD');
    down('KeyS');
    const m = input.sample().move;
    expect(Math.hypot(m.x, m.y)).toBeCloseTo(1, 10);
    expect(m.x).toBeCloseTo(Math.SQRT1_2, 10);
    expect(m.y).toBeCloseTo(Math.SQRT1_2, 10);
    down('KeyA');
    expect(input.sample().move).toEqual({ x: 0, y: 1 });
  });

  it('holds while either of two keys for the same direction is down', () => {
    down('KeyW');
    down('ArrowUp');
    up('KeyW');
    expect(input.sample().move).toEqual({ x: 0, y: -1 });
  });

  it('persists across samples while held', () => {
    down('KeyD');
    expect(input.sample().move).toEqual({ x: 1, y: 0 });
    expect(input.sample().move).toEqual({ x: 1, y: 0 });
  });
});

describe('actions', () => {
  it('maps J (shoot/check), K (pass), L (switch) and delivers each press exactly once', () => {
    down('KeyJ');
    expect(input.sample().action).toBe('shootOrCheck');
    expect(input.sample().action).toBeUndefined();
    down('KeyK');
    expect(input.sample().action).toBe('pass');
    down('KeyL');
    expect(input.sample().action).toBe('switch');
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 } });
  });

  it('ignores auto-repeat for action keys', () => {
    down('KeyJ');
    input.sample();
    down('KeyJ', { repeat: true });
    down('KeyJ', { repeat: true });
    expect(input.sample().action).toBeUndefined();
  });

  it('resolves simultaneous presses switch > shootOrCheck > pass and drops the rest', () => {
    down('KeyK');
    down('KeyJ');
    down('KeyL');
    expect(input.sample().action).toBe('switch');
    expect(input.sample().action).toBeUndefined();

    down('KeyK');
    down('KeyJ');
    expect(input.sample().action).toBe('shootOrCheck');
    expect(input.sample().action).toBeUndefined();
  });

  it('keeps a press that was released before the next sample', () => {
    down('KeyK');
    up('KeyK');
    expect(input.sample().action).toBe('pass');
  });

  it('ignores browser shortcuts with modifiers', () => {
    down('KeyL', { metaKey: true });
    down('KeyD', { ctrlKey: true });
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 } });
  });
});

describe('single-hand arcade layout', () => {
  it('maps Space to pass (switch without the ball) and J to shootOrCheck', () => {
    down('Space');
    expect(input.sample().action).toBe('pass');
    down('KeyJ');
    expect(input.sample().action).toBe('shootOrCheck');
  });

  it('keeps E, Enter and NumpadEnter as hidden aliases for shootOrCheck', () => {
    down('KeyE');
    expect(input.sample().action).toBe('shootOrCheck');
    down('Enter');
    expect(input.sample().action).toBe('shootOrCheck');
    down('NumpadEnter');
    expect(input.sample().action).toBe('shootOrCheck');
  });

  it('keeps one table of bindings: every key maps to exactly one action', () => {
    expect(ACTION_KEYS).toEqual({
      Space: 'pass',
      KeyJ: 'shootOrCheck',
      KeyK: 'pass',
      KeyL: 'switch',
      KeyE: 'shootOrCheck',
      Enter: 'shootOrCheck',
      NumpadEnter: 'shootOrCheck',
    });
  });

  it('holds sprint while either Shift is down, alongside movement', () => {
    down('ShiftLeft', { shiftKey: true });
    down('KeyD', { shiftKey: true });
    expect(input.sample()).toEqual({ move: { x: 1, y: 0 }, sprint: true });
    expect(input.sample().sprint).toBe(true);
    down('ShiftRight', { shiftKey: true });
    up('ShiftLeft');
    expect(input.sample().sprint).toBe(true);
    up('ShiftRight');
    expect(input.sample()).toEqual({ move: { x: 1, y: 0 } });
  });

  it('sprint alone does not move and omits the flag when released', () => {
    down('ShiftLeft');
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 }, sprint: true });
    up('ShiftLeft');
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 } });
  });

  it('actions fire while sprinting (Shift is not a blocking modifier)', () => {
    down('ShiftLeft', { shiftKey: true });
    down('Space', { shiftKey: true });
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 }, action: 'pass', sprint: true });
  });

  it('resolves Space + J in one tick as shootOrCheck (shoot beats pass)', () => {
    down('Space');
    down('KeyJ');
    expect(input.sample().action).toBe('shootOrCheck');
    expect(input.sample().action).toBeUndefined();
  });

  it('ignores auto-repeat for Space and Enter', () => {
    down('Space');
    input.sample();
    down('Space', { repeat: true });
    down('Enter', { repeat: true });
    expect(input.sample().action).toBeUndefined();
  });

  it('clears sprint on blur and on pause', () => {
    down('ShiftLeft');
    window.dispatchEvent(new Event('blur'));
    expect(input.sample().sprint).toBeUndefined();
    down('ShiftLeft');
    input.setPlaying(false);
    input.setPlaying(true);
    expect(input.sample().sprint).toBeUndefined();
  });

  it('leaves Space and Enter to focused buttons outside play', () => {
    input.setPlaying(false);
    expect(down('Space').defaultPrevented).toBe(false);
    expect(down('Enter').defaultPrevented).toBe(false);
  });
});

describe('clearing and play state', () => {
  it('clear() drops held keys and pending edges', () => {
    down('KeyD');
    down('KeyJ');
    input.clear();
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 } });
  });

  it('clears on window blur so no key sticks', () => {
    down('ArrowRight');
    window.dispatchEvent(new Event('blur'));
    expect(input.sample().move).toEqual({ x: 0, y: 0 });
  });

  it('setPlaying clears in both directions', () => {
    down('KeyD');
    down('KeyK');
    input.setPlaying(false);
    input.setPlaying(true);
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 } });
  });

  it('captures nothing and suppresses no scrolling while not playing', () => {
    input.setPlaying(false);
    const e = down('ArrowDown');
    down('KeyJ');
    expect(e.defaultPrevented).toBe(false);
    expect(input.sample()).toEqual({ move: { x: 0, y: 0 } });
  });

  it('suppresses scrolling for mapped keys only while playing', () => {
    expect(down('ArrowDown').defaultPrevented).toBe(true);
    expect(down('KeyJ').defaultPrevented).toBe(true);
    expect(down('Space').defaultPrevented).toBe(true);
    expect(down('ShiftLeft').defaultPrevented).toBe(true);
    expect(down('KeyQ').defaultPrevented).toBe(false);
    expect(down('Tab').defaultPrevented).toBe(false);
  });

  it('destroy removes listeners', () => {
    input.destroy();
    input = mountInput(window); // fresh handle for afterEach
    const stale = mountInput(window);
    stale.setPlaying(true);
    stale.destroy();
    down('KeyD');
    expect(stale.sample().move).toEqual({ x: 0, y: 0 });
  });
});

describe('legend and key table agree', () => {
  const legendKeys = CONTROL_LEGEND.flatMap((e) => e.keys);

  it('lists the primary action keys and never the hidden aliases', () => {
    expect(legendKeys).toEqual(expect.arrayContaining(['Space', 'J', 'K', 'L', 'Shift']));
    expect(legendKeys).not.toContain('E');
    expect(legendKeys).not.toContain('Enter');
  });

  it('every legend letter or Space is really bound, with the action its label names', () => {
    const label = (k: string) => CONTROL_LEGEND.find((e) => e.keys.includes(k))!.label;
    expect(ACTION_KEYS.KeyJ).toBe('shootOrCheck');
    expect(label('J')).toMatch(/shoot/);
    expect(ACTION_KEYS.KeyK).toBe('pass');
    expect(label('K')).toMatch(/pass/);
    expect(ACTION_KEYS.KeyL).toBe('switch');
    expect(label('L')).toMatch(/switch/);
    expect(ACTION_KEYS.Space).toBe('pass');
    expect(label('Space')).toMatch(/pass.*switch/);
  });
});

describe('sprint: tap Shift toggles a latched sprint, hold Shift sprints while held', () => {
  const clock = { t: 1000 };
  const wait = (ms: number) => void (clock.t += ms);
  /** A tap: down, short pause, up. */
  const tap = (code = 'ShiftLeft', ms = 80) => {
    down(code, { shiftKey: true });
    wait(ms);
    up(code);
  };
  beforeEach(() => {
    input.destroy();
    clock.t = 1000;
    input = mountInput(window, { now: () => clock.t });
    input.setPlaying(true);
  });

  it('a tap latches sprint on while the player moves, without holding Shift', () => {
    down('KeyW');
    expect(input.sample().sprint).toBeUndefined();
    tap();
    expect(input.sprintLatched()).toBe(true);
    expect(input.sample()).toEqual({ move: { x: 0, y: -1 }, sprint: true });
    wait(2000);
    expect(input.sample().sprint).toBe(true); // keeps sprinting as long as W is held
    down('KeyD');
    const diag = input.sample();
    expect(diag.sprint).toBe(true);
    expect(diag.move.x).toBeCloseTo(Math.SQRT1_2, 12);
    expect(diag.move.y).toBeCloseTo(-Math.SQRT1_2, 12);
  });

  it('a tap while standing still does not sprint until the player moves (within the grace)', () => {
    tap();
    expect(input.sprintLatched()).toBe(true);
    expect(input.sample().sprint).toBeUndefined();
    wait(200);
    down('KeyA');
    expect(input.sample().sprint).toBe(true);
  });

  it('another tap toggles it off; both Shift keys work', () => {
    down('KeyW');
    tap('ShiftLeft');
    expect(input.sprintLatched()).toBe(true);
    tap('ShiftRight');
    expect(input.sprintLatched()).toBe(false);
    expect(input.sample().sprint).toBeUndefined();
    tap('ShiftRight');
    expect(input.sprintLatched()).toBe(true);
  });

  it('HOLDING Shift longer than the tap threshold sprints while held and does not latch', () => {
    down('KeyW');
    down('ShiftLeft', { shiftKey: true });
    wait(SPRINT_TAP_MS + 50);
    expect(input.sample().sprint).toBe(true);
    up('ShiftLeft');
    expect(input.sprintLatched()).toBe(false);
    expect(input.sample().sprint).toBeUndefined();
  });

  it('while Shift is down sprint applies at once (a tap still sprints for its duration)', () => {
    down('KeyW');
    down('ShiftLeft', { shiftKey: true });
    expect(input.sample().sprint).toBe(true);
  });

  it('Shift pressed together with another key (Shift+W, Shift+Space) is a hold, never a tap', () => {
    down('ShiftLeft', { shiftKey: true });
    down('KeyW'); // another key pressed while Shift is down
    wait(60);
    up('ShiftLeft');
    expect(input.sprintLatched()).toBe(false);
    up('KeyW');
    down('ShiftLeft', { shiftKey: true });
    down('Space');
    wait(60);
    up('ShiftLeft');
    expect(input.sprintLatched()).toBe(false);
    expect(input.sample().action).toBe('pass');
  });

  it('a tap while other keys are ALREADY held works with every combo (W+D, W+A, W+D+Space, W+D+J)', () => {
    for (const extra of [[], ['KeyD'], ['KeyA'], ['KeyD', 'Space'], ['KeyD', 'KeyJ']]) {
      input.clear();
      down('KeyW');
      for (const k of extra) down(k);
      tap();
      const s = input.sample();
      expect(s.sprint, extra.join('+')).toBe(true);
      expect(s.move.y).toBeLessThan(0);
      for (const k of ['KeyW', ...extra]) up(k);
      input.clear();
    }
  });

  it('the latch ends after standing still for the grace period, not after a brief pause', () => {
    down('KeyW');
    tap();
    up('KeyW');
    wait(SPRINT_LATCH_GRACE_MS - 50); // a short stop to turn or aim keeps it
    down('KeyD');
    expect(input.sample().sprint).toBe(true);
    up('KeyD');
    wait(SPRINT_LATCH_GRACE_MS + 50); // a real stop ends it
    expect(input.sprintLatched()).toBe(false);
    down('KeyW');
    expect(input.sample().sprint).toBeUndefined();
  });

  it('exhaustion ends the latch (the sim would otherwise restart the sprint on its own)', () => {
    down('KeyW');
    tap();
    input.noteControlled(2, 0.4);
    expect(input.sprintLatched()).toBe(true);
    input.noteControlled(2, 0);
    expect(input.sprintLatched()).toBe(false);
    expect(input.sample().sprint).toBeUndefined();
  });

  it('a change of controlled athlete ends the latch; the same athlete keeps it', () => {
    down('KeyW');
    tap();
    input.noteControlled(2, 1);
    input.noteControlled(2, 0.9);
    expect(input.sprintLatched()).toBe(true);
    input.noteControlled(3, 1); // pass received / switch: the new athlete does not inherit the latch
    expect(input.sprintLatched()).toBe(false);
    expect(input.sample().sprint).toBeUndefined();
    tap(); // a fresh tap latches it for the new athlete
    input.noteControlled(3, 1);
    expect(input.sprintLatched()).toBe(true);
    expect(input.sample().sprint).toBe(true);
  });

  it('holding Shift is not a latch: it keeps sprinting through a change of athlete', () => {
    down('KeyW');
    down('ShiftLeft', { shiftKey: true });
    wait(SPRINT_TAP_MS + 50);
    input.noteControlled(2, 1);
    input.noteControlled(3, 1);
    expect(input.sample().sprint).toBe(true);
  });

  it('blur, pause (setPlaying) and clear() end the latch; nothing survives a screen change', () => {
    for (const end of [() => window.dispatchEvent(new Event('blur')), () => input.setPlaying(false), () => input.clear()]) {
      input.setPlaying(true);
      down('KeyW');
      tap();
      expect(input.sprintLatched()).toBe(true);
      end();
      expect(input.sprintLatched()).toBe(false);
      expect(input.sample().sprint).toBeUndefined();
      expect(input.heldKeys()).toEqual([]);
    }
  });

  it('a Shift press while not playing (menus) never latches', () => {
    input.setPlaying(false);
    tap();
    input.setPlaying(true);
    expect(input.sprintLatched()).toBe(false);
  });

  it('a Shift key-up lost to a blur mid-press cannot latch later', () => {
    down('ShiftLeft', { shiftKey: true });
    window.dispatchEvent(new Event('blur'));
    wait(10);
    up('ShiftLeft'); // arrives after the blur cleared everything
    expect(input.sprintLatched()).toBe(false);
  });

  it('peek and sample agree and peek never consumes the pending action', () => {
    down('KeyW');
    tap();
    down('Space');
    expect(input.peek()).toEqual({ move: { x: 0, y: -1 }, action: 'pass', sprint: true });
    expect(input.sample()).toEqual({ move: { x: 0, y: -1 }, action: 'pass', sprint: true });
    expect(input.sample().action).toBeUndefined();
  });

  it('the legend says how sprint works', () => {
    expect(CONTROL_LEGEND.find((e) => e.keys.includes('Shift'))?.label).toBe('tap to toggle sprint, hold to sprint');
  });
});
