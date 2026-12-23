// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { buildCpuIntents } from './game/ai';
import { createMatch, stepMatch } from './game/match';
import type { CourtView, MatchState, RenderFrame, ScreenView } from './game/types';
import type { InputHandle } from './input';
import { createSession, type SessionEnv } from './session';

// Phaser needs a canvas; only the pure describeCourt model is used here.
vi.mock('phaser', () => ({ AUTO: 0, Game: class {}, Scale: { FIT: 3, CENTER_BOTH: 1 } }));
import { describeCourt } from './ui/court';

class FakeDoc extends EventTarget {
  hidden = false;
}

function harness(spectate: boolean) {
  const win = new EventTarget();
  const doc = new FakeDoc();
  let pending: ((now: number) => void) | null = null;
  let now = 1000;
  const env: SessionEnv = {
    window: win,
    document: doc,
    requestFrame: (cb) => ((pending = cb), 1),
    cancelFrame: () => (pending = null),
    random: () => 0.3,
  };
  const frames: { tick: number; phase: string; shot: string; alpha: number }[] = [];
  const court: CourtView = {
    render(state: Readonly<MatchState>, frame?: RenderFrame) {
      const scene = describeCourt(state, { frame });
      frames.push({
        tick: state.tick,
        phase: state.phase,
        alpha: frame?.alpha ?? -1,
        shot: JSON.stringify({ t: scene.tokens.map((t) => [t.id, t.x, t.y]), b: [scene.ball.x, scene.ball.y] }),
      });
    },
    destroy() {},
  };
  const screens: ScreenView = { render() {}, destroy() {} };
  const input: InputHandle = {
    sample: () => ({ move: { x: 0, y: 0 } }),
    peek: () => ({ move: { x: 0, y: 0 } }),
    heldKeys: () => [],
    noteControlled() {},
    sprintLatched: () => false,
    clear() {},
    setPlaying() {},
    destroy() {},
  };
  const session = createSession(
    document.createElement('div'),
    {
      engine: { createMatch, stepMatch, buildCpuIntents },
      input,
      mountCourt: () => court,
      mountScreens: () => screens,
    },
    env,
    spectate ? { spectate: { home: 'pro', away: 'pro', speed: 1 } } : {},
  );
  const frame = (dt: number) => {
    now += dt;
    const cb = pending;
    pending = null;
    cb?.(now);
  };
  return { session, frames, frame, win };
}

describe('paused frames are bit-identical', () => {
  for (const mode of ['play', 'spectate'] as const) {
    it(`${mode}: Esc pause mid-match renders the same positions every frame`, () => {
      const h = harness(mode === 'spectate');
      if (mode === 'play') h.session.start({ difficulty: 'pro' });
      h.frame(16.7);
      for (let i = 0; i < 240; i += 1) h.frame(16 + (i % 3)); // irregular real frame times
      h.session.pause('user');
      const from = h.frames.length;
      for (let i = 0; i < 180; i += 1) h.frame(14 + (i % 5) * 2);
      const paused = h.frames.slice(from);
      expect(paused.length).toBeGreaterThan(100);
      const first = paused[0]!;
      for (const f of paused) {
        expect(f.tick).toBe(first.tick);
        expect(f.alpha).toBe(first.alpha);
        expect(f.shot).toBe(first.shot);
      }
    });
  }
});

describe('goal stoppage frames', () => {
  it('spectate: positions stop changing once the goal tick is past', () => {
    const h = harness(true);
    let guard = 0;
    while (!h.frames.some((f) => f.phase === 'goal') && guard++ < 40000) h.frame(16.7);
    expect(guard).toBeLessThan(40000);
    const start = h.frames.findIndex((f) => f.phase === 'goal');
    for (let i = 0; i < 30; i += 1) h.frame(16.7);
    const goal = h.frames.slice(start).filter((f) => f.phase === 'goal');
    expect(goal.length).toBeGreaterThan(20);
    const distinct = new Set(goal.map((f) => f.shot));
    // One picture for the tick that scored (still interpolating), then a frozen scene.
    expect(distinct.size).toBeLessThanOrEqual(2);
    expect(new Set(goal.slice(2).map((f) => f.shot)).size).toBe(1);
  });
});
