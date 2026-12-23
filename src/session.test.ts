// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MATCH_TICKS, PRESETS, STEP_MS } from './game/config';
import { fixtureMatch } from './game/fixture';
import type {
  CourtView,
  Intent,
  MatchSetup,
  MatchState,
  RenderFrame,
  Screen,
  ScreenActions,
  ScreenContext,
  ScreenView,
} from './game/types';
import type { CpuOptions } from './game/ai';
import type { InputHandle } from './input';
import {
  createSession,
  MAX_TICKS_PER_FRAME,
  parseAiStyleParams,
  parseSpectateParams,
  pickPreset,
  type SessionEnv,
  type SessionHandle,
  type SessionOptions,
} from './session';

// session.ts statically imports the Phaser court for mountSession; the driver tests inject
// view doubles, so keep Phaser (which needs a real canvas) out of jsdom.
vi.mock('./ui/court', () => ({ mountCourt: vi.fn() }));

describe('pickPreset', () => {
  it('maps the random range uniformly onto both presets', () => {
    expect(pickPreset(() => 0)).toBe(PRESETS[0]);
    expect(pickPreset(() => 0.499)).toBe(PRESETS[0]);
    expect(pickPreset(() => 0.5)).toBe(PRESETS[1]);
    expect(pickPreset(() => 0.999)).toBe(PRESETS[1]);
  });

  it('clamps out-of-range randomness', () => {
    expect(pickPreset(() => 1)).toBe(PRESETS[1]);
    expect(pickPreset(() => -0.1)).toBe(PRESETS[0]);
  });
});

// ---- test doubles ----

class FakeDoc extends EventTarget {
  hidden = false;
}

function makeHarness(random = () => 0, options: SessionOptions = {}) {
  const win = new EventTarget();
  const doc = new FakeDoc();
  let pendingFrame: ((now: number) => void) | null = null;
  let now = 1000;
  const env: SessionEnv = {
    window: win,
    document: doc,
    requestFrame: (cb) => {
      pendingFrame = cb;
      return 1;
    },
    cancelFrame: () => {
      pendingFrame = null;
    },
    random,
  };

  const steps: { human: Intent; state: MatchState }[] = [];
  const created: MatchState[] = [];
  const engine = {
    createMatch: vi.fn((preset, setup?: Partial<Omit<MatchSetup, 'preset'>>) => {
      const s = fixtureMatch(preset, setup);
      created.push(s);
      return s;
    }),
    stepMatch: vi.fn((state: MatchState, human: Intent) => {
      steps.push({ human, state });
      if (state.phase === 'finished') return;
      state.ticksRemaining -= 1;
      state.athletes[1]!.position.x += 1; // athlete 2 walks right: interpolation probe
      state.ball.position.y += 2;
      if (state.ticksRemaining <= 0) state.phase = 'finished';
    }),
    buildCpuIntents: vi.fn((_s: Readonly<MatchState>, _o?: CpuOptions) => cpuIntents),
  };

  let cpuIntents: ReadonlyMap<number, Intent> = new Map();
  let nextMove = { x: 0, y: 0 };
  const input: InputHandle & { log: string[] } = {
    log: [],
    sample: vi.fn(() => ({ move: nextMove })),
    peek: vi.fn(() => ({ move: nextMove })),
    heldKeys: vi.fn(() => []),
    noteControlled: vi.fn(),
    sprintLatched: vi.fn(() => false),
    clear: vi.fn(() => input.log.push('clear')),
    setPlaying: vi.fn((active: boolean) => input.log.push(`playing:${active}`)),
    destroy: vi.fn(),
  };

  const courtRenders: MatchState[] = [];
  const frames: { alpha: number; prevX: number | undefined; curX: number; prevBallY: number }[] = [];
  const court: CourtView = {
    render: (s, f?: RenderFrame) => {
      courtRenders.push(s);
      if (f) frames.push({ alpha: f.alpha, prevX: f.prev.athletes.get(2)?.x, curX: s.athletes[1]!.position.x, prevBallY: f.prev.ball.y });
    },
    destroy: vi.fn(),
  };
  const screenRenders: Screen[] = [];
  const contexts: (ScreenContext | undefined)[] = [];
  let actions!: ScreenActions;
  const screens: ScreenView = {
    render: (sc, _st, ctx) => {
      screenRenders.push(sc);
      contexts.push(ctx);
    },
    destroy: vi.fn(),
  };
  const mountCourt = vi.fn(() => court);
  const mountScreens = vi.fn((_h: HTMLElement, a: ScreenActions) => {
    actions = a;
    return screens;
  });

  const host = document.createElement('div');
  const session: SessionHandle = createSession(
    host,
    { engine, input, mountCourt, mountScreens },
    env,
    options,
  );

  /** Advance wall clock by ms and run one animation frame. */
  const frame = (ms: number) => {
    now += ms;
    const cb = pendingFrame;
    pendingFrame = null;
    cb?.(now);
  };
  /** Frame that only establishes the baseline after start/resume. */
  const tickedBy = (fn: () => void) => {
    const before = engine.stepMatch.mock.calls.length;
    fn();
    return engine.stepMatch.mock.calls.length - before;
  };

  return {
    session, env, win, doc, host, engine, input, court, screens, courtRenders, screenRenders,
    mountCourt, mountScreens, steps, created, frame, tickedBy, frames, contexts,
    setCpu: (m: ReadonlyMap<number, Intent>) => { cpuIntents = m; },
    get actions() { return actions; },
    setMove: (m: { x: number; y: number }) => { nextMove = m; },
    hasFrame: () => pendingFrame !== null,
  };
}

let h: ReturnType<typeof makeHarness>;
beforeEach(() => {
  h = makeHarness();
});
afterEach(() => h.session.destroy());

const playFrames = (n: number, ms = STEP_MS) => {
  for (let i = 0; i < n; i++) h.frame(ms);
};

describe('session lifecycle', () => {
  it('mounts on the landing screen without a match', () => {
    expect(h.session.screen).toBe('landing');
    expect(h.session.state).toBeNull();
    expect(h.screenRenders.at(-1)).toBe('landing');
    expect(h.engine.createMatch).not.toHaveBeenCalled();
    expect(h.mountCourt).toHaveBeenCalledWith(h.host);
    expect(h.mountScreens).toHaveBeenCalledWith(h.host, expect.anything());
    // Landing frames never tick.
    expect(h.tickedBy(() => playFrames(10))).toBe(0);
  });

  it('start creates a fresh match with the picked preset and enables input', () => {
    h.actions.start();
    expect(h.session.screen).toBe('match');
    expect(h.engine.createMatch).toHaveBeenCalledWith(PRESETS[0], {
      difficulty: { home: 'pro', away: 'amateur' },
      seed: 0,
    });
    expect(h.session.state?.ticksRemaining).toBe(MATCH_TICKS);
    expect(h.input.log).toContain('playing:true');
  });

  it('advances one fixed tick per STEP_MS, passing human and cpu intents', () => {
    h.actions.start();
    h.setMove({ x: 1, y: 0 });
    expect(h.tickedBy(() => h.frame(0))).toBe(0); // baseline frame
    expect(h.tickedBy(() => h.frame(STEP_MS * 3 + 0.5))).toBe(3);
    expect(h.steps.at(-1)?.human).toEqual({ move: { x: 1, y: 0 } });
    expect(h.engine.buildCpuIntents).toHaveBeenCalledTimes(3);
    // Fractional remainder carries over.
    expect(h.tickedBy(() => h.frame(STEP_MS - 0.25))).toBe(1);
  });

  it('caps frame delta and catch-up ticks after a long hitch', () => {
    h.actions.start();
    h.frame(0);
    expect(h.tickedBy(() => h.frame(5000))).toBe(MAX_TICKS_PER_FRAME);
    // Excess time is dropped, not replayed.
    expect(h.tickedBy(() => h.frame(STEP_MS))).toBeLessThanOrEqual(2);
  });

  it('renders court and screens every frame during a match', () => {
    h.actions.start();
    const before = h.courtRenders.length;
    playFrames(3);
    expect(h.courtRenders.length).toBe(before + 3);
    expect(h.screenRenders.at(-1)).toBe('match');
  });
});

describe('pause', () => {
  it('window blur pauses, clears input and advances zero ticks while paused', () => {
    h.actions.start();
    playFrames(5);
    const ticks = h.session.state!.ticksRemaining;
    h.input.log.length = 0;
    h.win.dispatchEvent(new Event('blur'));
    expect(h.session.screen).toBe('paused');
    expect(h.input.log).toEqual(['playing:false']);
    expect(h.tickedBy(() => playFrames(120))).toBe(0);
    expect(h.session.state!.ticksRemaining).toBe(ticks);
    expect(h.screenRenders.at(-1)).toBe('paused');
  });

  it('hidden document pauses and hidden frames never tick', () => {
    h.actions.start();
    h.frame(0);
    h.doc.hidden = true;
    expect(h.tickedBy(() => h.frame(STEP_MS * 3))).toBe(0);
    h.doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.session.screen).toBe('paused');
  });

  it('resume requires an explicit action and wall time spent paused never enters the sim', () => {
    h.actions.start();
    playFrames(3);
    h.win.dispatchEvent(new Event('blur'));
    h.frame(60_000);
    h.input.log.length = 0;
    h.actions.resume();
    expect(h.session.screen).toBe('match');
    expect(h.input.log).toEqual(['playing:true']);
    expect(h.tickedBy(() => h.frame(60_000))).toBe(0); // first frame is a baseline
    expect(h.tickedBy(() => h.frame(STEP_MS))).toBe(1);
  });

  it('ignores blur outside a live match', () => {
    h.win.dispatchEvent(new Event('blur'));
    expect(h.session.screen).toBe('landing');
    h.actions.resume();
    expect(h.session.screen).toBe('landing');
  });
});

describe('full time and replay', () => {
  const runToEnd = () => {
    h.actions.start();
    h.frame(0);
    let guard = 0;
    while (h.session.screen === 'match' && guard++ < 10_000) h.frame(STEP_MS * MAX_TICKS_PER_FRAME);
  };

  it('shows the result once the match finishes and stops ticking', () => {
    runToEnd();
    expect(h.session.screen).toBe('result');
    expect(h.session.state!.phase).toBe('finished');
    expect(h.input.log.at(-1)).toBe('playing:false');
    expect(h.tickedBy(() => playFrames(30))).toBe(0);
    expect(h.screenRenders.at(-1)).toBe('result');
  });

  it('play again builds a new state without remounting views or listeners', () => {
    runToEnd();
    const first = h.session.state!;
    h.actions.start();
    const second = h.session.state!;
    expect(second).not.toBe(first);
    expect(second.ticksRemaining).toBe(MATCH_TICKS);
    expect(second.score).toEqual({ home: 0, away: 0 });
    expect(h.session.screen).toBe('match');
    expect(h.mountCourt).toHaveBeenCalledTimes(1);
    expect(h.mountScreens).toHaveBeenCalledTimes(1);
    // Only the new state is stepped; the finished one is untouched.
    h.frame(0);
    h.frame(STEP_MS);
    expect(h.steps.at(-1)?.state).toBe(second);
  });

  it('start is ignored while a match is live or paused (no duplicate clocks)', () => {
    h.actions.start();
    h.actions.start();
    expect(h.engine.createMatch).toHaveBeenCalledTimes(1);
    h.session.pause();
    h.actions.start();
    expect(h.engine.createMatch).toHaveBeenCalledTimes(1);
  });

  it('draws a new preset per start using injected randomness', () => {
    let r = 0;
    h.session.destroy();
    h = makeHarness(() => r);
    h.actions.start();
    h.session.pause();
    // finish quickly: flip to result through the engine double
    h.session.state!.phase = 'finished';
    h.actions.resume();
    h.frame(0);
    h.frame(STEP_MS);
    expect(h.session.screen).toBe('result');
    r = 0.999;
    h.actions.start();
    expect(h.engine.createMatch.mock.calls.map((c) => c[0])).toEqual([PRESETS[0], PRESETS[1]]);
  });
});

describe('destroy', () => {
  it('tears down views, input, frames and listeners', () => {
    h.actions.start();
    h.session.destroy();
    expect(h.court.destroy).toHaveBeenCalled();
    expect(h.screens.destroy).toHaveBeenCalled();
    expect(h.input.destroy).toHaveBeenCalled();
    expect(h.hasFrame()).toBe(false);
    h.win.dispatchEvent(new Event('blur'));
    expect(h.session.screen).toBe('match');
  });
});

describe('difficulty and seeds', () => {
  it('start uses the picked opponent level, pro teammates and a fresh seed per match', () => {
    h.session.destroy();
    let r = 0.25;
    h = makeHarness(() => r);
    h.actions.start({ difficulty: 'legend' });
    const [, setup] = h.engine.createMatch.mock.calls[0]!;
    expect(setup).toEqual({ difficulty: { home: 'pro', away: 'legend' }, seed: Math.floor(0.25 * 2 ** 32) });
    expect(h.session.context).toEqual({ mode: 'play', speed: 1, difficulty: 'legend' });
    // Play Again with no args keeps the last level.
    h.session.state!.phase = 'finished';
    h.frame(0);
    h.frame(STEP_MS);
    r = 0.5;
    h.actions.start();
    const [, again] = h.engine.createMatch.mock.calls[1]!;
    expect(again?.difficulty).toEqual({ home: 'pro', away: 'legend' });
    expect(again?.seed).not.toBe(setup?.seed);
  });

  it('passes the screen context on every render', () => {
    h.actions.start({ difficulty: 'rookie' });
    h.frame(0);
    expect(h.contexts.at(-1)).toEqual({ mode: 'play', speed: 1, difficulty: 'rookie' });
  });
});

describe('spectate (AI vs AI)', () => {
  it('parses the dev-only AI style request: both teams, or one, and ignores unknown styles', () => {
    expect(parseAiStyleParams('')).toBeNull();
    expect(parseAiStyleParams('?aistyle=standard')).toEqual({ home: 'standard', away: 'standard' });
    expect(parseAiStyleParams('?aistyle=attacking')).toEqual({ home: 'attacking', away: 'attacking' });
    expect(parseAiStyleParams('?aistylehome=attacking')).toEqual({ home: 'attacking' });
    expect(parseAiStyleParams('?aistyle=attacking&aistyleaway=standard')).toEqual({ home: 'attacking', away: 'standard' });
    expect(parseAiStyleParams('?aistyle=monster')).toBeNull();
  });

  it('parses URL params with safe fallbacks', () => {
    expect(parseSpectateParams('')).toBeNull();
    expect(parseSpectateParams('?spectate=0&home=pro')).toBeNull();
    expect(parseSpectateParams('?spectate=1&home=pro&away=legend&speed=4')).toEqual({
      home: 'pro',
      away: 'legend',
      speed: 4,
    });
    expect(parseSpectateParams('?spectate=1&home=godlike&speed=3')).toEqual({
      home: 'amateur',
      away: 'amateur',
      speed: 1,
    });
  });

  it('auto-starts from URL params with both sides AI-controlled and no input capture', () => {
    h.session.destroy();
    h = makeHarness(() => 0, { spectate: { home: 'rookie', away: 'legend', speed: 2 } });
    expect(h.session.screen).toBe('match');
    expect(h.session.context).toEqual({ mode: 'spectate', speed: 2, difficulty: 'amateur' });
    expect(h.engine.createMatch.mock.calls[0]![1]?.difficulty).toEqual({ home: 'rookie', away: 'legend' });
    expect(h.input.setPlaying).toHaveBeenLastCalledWith(false);
  });

  it('feeds the AI intent for the controlled athlete as the human intent', () => {
    const own: Intent = { move: { x: 0, y: 1 }, action: 'pass' };
    h.setCpu(new Map([[2, own]]));
    h.actions.watch({ home: 'pro', away: 'allstar' });
    h.frame(0);
    h.frame(STEP_MS);
    expect(h.engine.buildCpuIntents).toHaveBeenLastCalledWith(h.session.state, { controlHome: true });
    expect(h.steps.at(-1)?.human).toBe(own);
    expect(h.input.sample).not.toHaveBeenCalled();
  });

  it('sets the dev AI style in the match setup: both teams in spectate, only the opponent in solo play', () => {
    h.session.destroy();
    h = makeHarness(() => 0, { spectate: { home: 'pro', away: 'pro', speed: 1 }, aiStyles: { home: 'attacking', away: 'attacking' } });
    expect(h.engine.createMatch.mock.calls.at(-1)![1]?.aiStyle).toEqual({ home: 'attacking', away: 'attacking' });

    h.session.destroy();
    h = makeHarness(() => 0, { aiStyles: { home: 'attacking', away: 'attacking' } });
    h.actions.start();
    // Solo play: the human's own side and teammates stay standard.
    expect(h.engine.createMatch.mock.calls.at(-1)![1]?.aiStyle).toEqual({ home: 'standard', away: 'attacking' });
  });

  it('a style function (the DEV menu setting) is read at each match start, so a change applies from the next match', () => {
    h.session.destroy();
    let pick: { home: 'attacking'; away: 'attacking' } | null = null;
    h = makeHarness(() => 0, { aiStyles: () => pick });
    pick = { home: 'attacking', away: 'attacking' }; // changed after mount (in the DEV panel), before Start Match
    h.actions.start();
    expect(h.engine.createMatch.mock.calls.at(-1)![1]?.aiStyle).toEqual({ home: 'standard', away: 'attacking' });
  });

  it('sets no style and calls the AI exactly as before when none is requested (production)', () => {
    h.session.destroy();
    h = makeHarness(() => 0, { aiStyles: null });
    h.actions.start();
    h.frame(0);
    h.frame(STEP_MS);
    expect(h.engine.createMatch.mock.calls.at(-1)![1]).not.toHaveProperty('aiStyle');
    expect(h.engine.buildCpuIntents).toHaveBeenLastCalledWith(h.session.state);
  });

  it('watch defaults both sides to the landing difficulty', () => {
    h.actions.start({ difficulty: 'allstar' });
    h.session.pause();
    h.session.state!.phase = 'finished';
    h.session.resume();
    h.frame(0);
    h.frame(STEP_MS);
    h.actions.watch();
    expect(h.engine.createMatch.mock.calls.at(-1)![1]?.difficulty).toEqual({ home: 'allstar', away: 'allstar' });
  });

  it('runs `speed` ticks per step interval and scales the catch-up cap', () => {
    h.session.destroy();
    h = makeHarness(() => 0, { spectate: { home: 'pro', away: 'pro', speed: 4 } });
    h.frame(0);
    expect(h.tickedBy(() => h.frame(STEP_MS))).toBe(4);
    expect(h.tickedBy(() => h.frame(5000))).toBe(4 * MAX_TICKS_PER_FRAME);
    h.session.setSpeed(8);
    expect(h.tickedBy(() => h.frame(STEP_MS))).toBeGreaterThanOrEqual(8);
  });

  it('changes speed with 1/2/4/8 hotkeys only while spectating', () => {
    h.actions.start();
    h.win.dispatchEvent(Object.assign(new Event('keydown'), { code: 'Digit4' }));
    expect(h.session.context.speed).toBe(1);
    h.session.destroy();
    h = makeHarness(() => 0, { spectate: { home: 'pro', away: 'pro', speed: 1 } });
    h.win.dispatchEvent(Object.assign(new Event('keydown'), { code: 'Digit8' }));
    expect(h.session.context.speed).toBe(8);
    h.win.dispatchEvent(Object.assign(new Event('keydown'), { code: 'Digit3' }));
    expect(h.session.context.speed).toBe(8);
  });

  it('flags spectate render frames so the court hides human markers', () => {
    const seen: (boolean | undefined)[] = [];
    h.court.render = (_s, f) => void seen.push(f?.spectate);
    h.actions.watch();
    expect(seen.at(-1)).toBe(true);
    h.session.pause();
    h.session.state!.phase = 'finished';
    h.session.resume();
    h.frame(0);
    h.frame(STEP_MS);
    h.actions.start();
    expect(seen.at(-1)).toBe(false);
  });

  it('still pauses on blur', () => {
    h.actions.watch();
    h.win.dispatchEvent(new Event('blur'));
    expect(h.session.screen).toBe('paused');
    h.actions.resume();
    expect(h.session.screen).toBe('match');
    expect(h.input.setPlaying).toHaveBeenLastCalledWith(false);
  });
});

describe('render interpolation', () => {
  it('passes alpha in [0,1) with prev = positions before the latest tick', () => {
    h.actions.start();
    h.frame(0);
    h.frame(STEP_MS * 1.5); // one tick, half a tick left over
    const f = h.frames.at(-1)!;
    expect(f.alpha).toBeCloseTo(0.5, 5);
    expect(f.curX - f.prevX!).toBeCloseTo(1, 5);
    h.frame(STEP_MS * 0.25);
    expect(h.frames.at(-1)!.alpha).toBeCloseTo(0.75, 5);
  });

  it('snaps prev to current on start, pause and finish (no smear)', () => {
    h.actions.start();
    let f = h.frames.at(-1)!;
    expect(f.prevX).toBe(f.curX);
    h.frame(0);
    h.frame(STEP_MS * 2);
    h.session.pause();
    f = h.frames.at(-1)!;
    expect(f.prevX).toBe(f.curX);
    expect(f.alpha).toBe(0);
  });

  it('snaps prev at kickoff after a goal stoppage', () => {
    h.actions.start();
    const s = h.session.state!;
    s.phase = 'goal';
    h.engine.stepMatch.mockImplementationOnce((st: MatchState) => {
      st.phase = 'playing'; // kickoff this tick
      st.athletes[1]!.position.x = 999;
    });
    h.frame(0);
    h.frame(STEP_MS);
    const f = h.frames.at(-1)!;
    expect(f.curX).toBe(999);
    expect(f.prevX).toBe(999);
  });
});

describe('pause menu (polish)', () => {
  const key = (code: string, init: Record<string, unknown> = {}) => {
    const e = Object.assign(new Event('keydown', { cancelable: true }), { code, ...init });
    h.win.dispatchEvent(e);
    return e;
  };

  it('Esc and P pause on demand and toggle back to the match', () => {
    h.actions.start();
    expect(key('Escape').defaultPrevented).toBe(true);
    expect(h.session.screen).toBe('paused');
    expect(h.session.context.pauseReason).toBe('user');
    expect(h.input.setPlaying).toHaveBeenLastCalledWith(false);
    key('Escape');
    expect(h.session.screen).toBe('match');
    expect(h.input.setPlaying).toHaveBeenLastCalledWith(true);
    key('KeyP');
    expect(h.session.screen).toBe('paused');
    key('KeyP');
    expect(h.session.screen).toBe('match');
    expect(h.session.context.pauseReason).toBeUndefined();
  });

  it('ignores pause keys with modifiers, on repeat, and outside a match', () => {
    key('KeyP');
    expect(h.session.screen).toBe('landing');
    h.actions.start();
    key('KeyP', { metaKey: true });
    key('Escape', { repeat: true });
    expect(h.session.screen).toBe('match');
  });

  it('paused time never ticks and the blur reason is reported', () => {
    h.actions.start();
    h.frame(0);
    h.win.dispatchEvent(new Event('blur'));
    expect(h.session.context.pauseReason).toBe('blur');
    expect(h.tickedBy(() => h.frame(5000))).toBe(0);
  });

  it('restart starts a fresh match in the same mode with the same levels and a new seed', () => {
    h.session.destroy();
    let r = 0.1;
    h = makeHarness(() => r);
    h.actions.start({ difficulty: 'allstar' });
    const first = h.session.state!;
    key('Escape');
    r = 0.7;
    h.actions.restart();
    const second = h.session.state!;
    expect(second).not.toBe(first);
    expect(h.session.screen).toBe('match');
    expect(second.difficulty).toEqual({ home: 'pro', away: 'allstar' });
    expect(second.seed).not.toBe(first.seed);
    expect(h.input.setPlaying).toHaveBeenLastCalledWith(true);
  });

  it('restart keeps spectate mode, levels and speed', () => {
    h.session.destroy();
    h = makeHarness(() => 0, { spectate: { home: 'rookie', away: 'legend', speed: 4 } });
    key('Escape');
    expect(h.session.context).toMatchObject({ mode: 'spectate', speed: 4, pauseReason: 'user' });
    h.actions.restart();
    expect(h.session.context).toMatchObject({ mode: 'spectate', speed: 4 });
    expect(h.session.state!.difficulty).toEqual({ home: 'rookie', away: 'legend' });
    expect(h.input.setPlaying).toHaveBeenLastCalledWith(false);
  });

  it('restart is ignored during live play and on landing', () => {
    h.actions.restart();
    expect(h.engine.createMatch).not.toHaveBeenCalled();
    h.actions.start();
    h.actions.restart();
    expect(h.engine.createMatch).toHaveBeenCalledTimes(1);
  });

  it('restart works from the result screen too', () => {
    h.actions.start();
    h.session.state!.phase = 'finished';
    h.frame(0);
    h.frame(STEP_MS);
    expect(h.session.screen).toBe('result');
    h.actions.restart();
    expect(h.session.screen).toBe('match');
    expect(h.engine.createMatch).toHaveBeenCalledTimes(2);
  });

  it('setup returns to landing from pause or result, keeping the picked level', () => {
    h.actions.start({ difficulty: 'legend' });
    key('KeyP');
    h.actions.setup();
    expect(h.session.screen).toBe('landing');
    expect(h.session.state).toBeNull();
    expect(h.session.context).toEqual({ mode: 'play', speed: 1, difficulty: 'legend' });
    expect(h.input.setPlaying).toHaveBeenLastCalledWith(false);
    expect(h.tickedBy(() => { h.frame(0); h.frame(STEP_MS * 3); })).toBe(0);
    expect(h.screenRenders.at(-1)).toBe('landing');
    // Then Start works again as from a first load.
    h.actions.start();
    expect(h.session.screen).toBe('match');
  });

  it('setup from a spectate result goes back to play-mode landing', () => {
    h.actions.watch();
    h.session.state!.phase = 'finished';
    h.frame(0);
    h.frame(STEP_MS);
    h.actions.setup();
    expect(h.session.screen).toBe('landing');
    expect(h.session.context.mode).toBe('play');
  });
});

describe('spectate debug overlay (strategy phase 1)', () => {
  const key = (code: string) => h.win.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { code }));
  const frames: (boolean | undefined)[] = [];

  it('O toggles the overlay in spectate only, off by default, visible in frame and context', () => {
    h.court.render = (_s, f) => void frames.push(f?.debug);
    h.actions.start();
    key('KeyO');
    expect(h.session.context.debugOverlay).toBeUndefined();
    expect(frames.at(-1)).toBe(false);
    h.session.pause();
    h.actions.setup();
    h.actions.watch();
    expect(frames.at(-1)).toBe(false);
    key('KeyO');
    expect(h.session.context.debugOverlay).toBe(true);
    expect(frames.at(-1)).toBe(true);
    key('KeyP');
    key('KeyO'); // also toggles while paused
    expect(h.session.context.debugOverlay).toBeUndefined();
    key('KeyO');
    key('KeyP');
    expect(frames.at(-1)).toBe(true);
    // Leaving spectate hides it; play frames never carry it.
    h.session.pause();
    h.actions.setup();
    h.actions.start();
    expect(frames.at(-1)).toBe(false);
    expect(h.session.context.debugOverlay).toBeUndefined();
  });
});
