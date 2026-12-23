// @vitest-environment jsdom
// The REAL keyboard path: mountInput (window events) -> Rollback sample -> frame for tick + delay ->
// two-human sim -> the local seat's athlete moves. Guards against "controls do nothing" online.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { mountInput, type InputHandle } from '../input';
import { MatchSim } from './match-sim';
import { Rollback } from './rollback';

const key = (type: 'keydown' | 'keyup', code: string) => window.dispatchEvent(new KeyboardEvent(type, { code, cancelable: true, bubbles: true }));

let input: InputHandle;
beforeEach(() => {
  input = mountInput(window, { clearOnBlur: false });
  input.setPlaying(true);
});
afterEach(() => input.destroy());

const mk = (side: 'home' | 'away') => {
  const sim = new MatchSim({ seed: 3, preset: PRESETS[0]!.id, difficulty: { home: 'pro', away: 'pro' }, inputDelay: 2 });
  const rb = new Rollback({ sim, side, sample: () => input.sample() });
  const peer = side === 'home' ? 'away' : 'home';
  const run = (ticks: number) => {
    for (let i = 0; i < ticks; i++) {
      rb.receiveActual(peer, sim.tick, 0); // the opponent stands still
      rb.advance();
    }
  };
  const me = () => {
    const id = sim.state.controlledId[side]!;
    return sim.state.athletes.find((a) => a.id === id)!;
  };
  return { sim, rb, run, me };
};

describe('keyboard -> rollback client -> sim', () => {
  for (const side of ['home', 'away'] as const) {
    it(`${side} seat: holding a direction moves the local seat's athlete`, () => {
      const g = mk(side);
      g.run(10);
      const x0 = g.me().position.x;
      key('keydown', side === 'home' ? 'KeyD' : 'KeyA');
      g.run(30);
      const dx = g.me().position.x - x0;
      expect(side === 'home' ? dx : -dx).toBeGreaterThan(20);
    });
  }

  it('the held key appears in the frame sent for tick + inputDelay', () => {
    const g = mk('home');
    g.run(5);
    key('keydown', 'KeyD');
    const t = g.sim.tick;
    g.run(1);
    const newest = g.rb.outFrames().at(-1)!;
    expect(newest[0]).toBe(t + 2); // sampled at tick t for tick t + delay (2)
    expect(newest[1] & 15).toBe(3); // direction index 3 = right
  });

  it('an action press is sent exactly once and peek() does not consume it', () => {
    const g = mk('home');
    g.run(5);
    key('keydown', 'Space');
    expect(input.peek().action).toBe('pass');
    expect(input.peek().action).toBe('pass');
    g.run(8);
    key('keyup', 'Space');
    g.run(8);
    const sent = (g.rb as unknown as { inp: { home: (number | undefined)[] } }).inp.home.filter((c) => c !== undefined && (c >> 4) & 3).length;
    expect(sent).toBe(1);
  });

  it('shift sprints', () => {
    const g = mk('home');
    g.run(5);
    key('keydown', 'KeyD');
    key('keydown', 'ShiftLeft');
    g.run(2);
    expect(g.rb.outFrames().at(-1)![1] & 64).toBe(64);
  });

  it('a window blur does NOT drop held keys when clearOnBlur is off (spurious focus events)', () => {
    key('keydown', 'KeyW');
    window.dispatchEvent(new Event('blur'));
    expect(input.heldKeys()).toContain('KeyW');
    expect(input.peek().move.y).toBe(-1);
  });

  it('default input still clears on blur (solo play)', () => {
    const solo = mountInput(window);
    solo.setPlaying(true);
    key('keydown', 'KeyW');
    window.dispatchEvent(new Event('blur'));
    expect(solo.heldKeys()).toEqual([]);
    solo.destroy();
  });

  it('an idle seat stands still (neutral input is not AI-driven)', () => {
    const g = mk('away');
    g.run(20);
    const p0 = { ...g.me().position };
    g.run(40); // no keys: the athlete under human control must not wander
    const p1 = g.me().position;
    // the controlled athlete may be knocked by others, but it never runs by itself
    expect(Math.hypot(p1.x - p0.x, p1.y - p0.y)).toBeLessThan(60);
    expect(g.sim.state.athletes.find((a) => a.id === g.sim.state.controlledId.away)).toBeDefined();
  });
});

describe('mountInput onKey diagnostics', () => {
  it('reports mapped key events with accepted/rejected reasons', () => {
    const seen: { type: string; code: string; repeat: boolean; accepted: boolean; reason?: string }[] = [];
    const h = mountInput(window, { clearOnBlur: false, onKey: (r) => seen.push(r) });
    const k = (type: 'keydown' | 'keyup', code: string, o: KeyboardEventInit = {}) => window.dispatchEvent(new KeyboardEvent(type, { code, cancelable: true, bubbles: true, ...o }));
    k('keydown', 'KeyD'); // not playing yet
    h.setPlaying(true);
    k('keydown', 'KeyD');
    k('keydown', 'KeyD', { repeat: true });
    k('keydown', 'Space');
    k('keydown', 'Space', { repeat: true });
    k('keydown', 'KeyD', { ctrlKey: true });
    k('keydown', 'KeyQ'); // unmapped: never reported
    k('keyup', 'KeyD');
    k('keyup', 'KeyD'); // already released
    h.destroy();
    expect(seen.map((r) => `${r.type}:${r.code}:${r.repeat ? 'rep' : '-'}:${r.accepted ? 'ok' : r.reason}`)).toEqual([
      'down:KeyD:-:notPlaying',
      'down:KeyD:-:ok',
      'down:KeyD:rep:ok',
      'down:Space:-:ok',
      'down:Space:rep:repeat',
      'down:KeyD:-:modifier',
      'up:KeyD:-:ok',
      'up:KeyD:-:notHeld',
    ]);
  });
});
