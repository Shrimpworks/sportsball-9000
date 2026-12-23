// Browser session driver. Owned by the lead.
//
// The driver is the only source of match ticks: one fixed-step accumulator advanced from
// animation frames, capped per frame. It owns UI screens, pause and the play/spectate mode;
// MatchState.phase is purely match play. Paused or hidden time never enters the simulation.
//
// Rendering is interpolated: the driver keeps the positions from before the latest tick and
// hands the court `RenderFrame { alpha, prev }`, where alpha is the fraction of the next tick
// already accumulated. `prev` snaps to the current positions on start, kickoff and whenever
// time is not advancing, so teleports never smear.

import { buildCpuIntents, type CpuOptions } from './game/ai';
import { isAiStyle, type AiStyle } from './game/ai-style';
import { devAiStyles } from './dev-mode/ai-style';
import {
  DEFAULT_DIFFICULTY,
  DIFFICULTIES,
  PRESETS,
  SPECTATE_SPEEDS,
  STEP_MS,
  TEAMMATE_DIFFICULTY,
} from './game/config';
import { createMatch, stepMatch } from './game/match';
import { randomSeed } from './game/rng';
import type {
  CourtView,
  Difficulty,
  Intent,
  MatchPreset,
  MatchSetup,
  MatchState,
  PauseReason,
  RenderFrame,
  Screen,
  ScreenActions,
  ScreenContext,
  ScreenView,
  SessionMode,
  SpectateSpeed,
  Team,
  Vec,
} from './game/types';
import { mountInput, type InputHandle } from './input';
import { mountCourt } from './ui/court';
import { mountScreens } from './ui/screens';
import { mountOnlineApp } from './online/app';
import { mountOnline } from './ui/online';
import type { AudioView } from './audio/director';
import { createAudioSystem } from './audio';
import { mountSoundControls } from './ui/sound-controls';

/** Largest frame delta fed to the accumulator (ms). Longer gaps are treated as a hitch. */
export const MAX_FRAME_MS = 100;
/** Catch-up limit: most tick intervals per animation frame (each runs `speed` ticks). */
export const MAX_TICKS_PER_FRAME = 5;
/** Absorbs float error so a frame of exactly STEP_MS always yields one tick. */
const STEP_EPSILON = 1e-6;

const IDLE: Intent = { move: { x: 0, y: 0 } };

/** Uniform pick of a matchup. `random` returns [0, 1). */
export function pickPreset(random: () => number): MatchPreset {
  const i = Math.floor(random() * PRESETS.length);
  return PRESETS[Math.min(Math.max(i, 0), PRESETS.length - 1)]!;
}

export type SpectateRequest = { home: Difficulty; away: Difficulty; speed: SpectateSpeed };

const isDifficulty = (v: string | null): v is Difficulty =>
  v !== null && (DIFFICULTIES as readonly string[]).includes(v);

const toSpeed = (v: string | null): SpectateSpeed | null => {
  const n = Number(v);
  return (SPECTATE_SPEEDS as readonly number[]).includes(n) ? (n as SpectateSpeed) : null;
};

/** `?spectate=1&home=pro&away=legend&speed=4` -> request; null unless spectate=1. */
export function parseSpectateParams(search: string): SpectateRequest | null {
  const p = new URLSearchParams(search);
  if (p.get('spectate') !== '1') return null;
  const home = p.get('home');
  const away = p.get('away');
  return {
    home: isDifficulty(home) ? home : DEFAULT_DIFFICULTY,
    away: isDifficulty(away) ? away : DEFAULT_DIFFICULTY,
    speed: toSpeed(p.get('speed')) ?? 1,
  };
}

/**
 * Dev/internal AI style request from the URL: `?aistyle=attacking` sets both teams,
 * `aistylehome=` / `aistyleaway=` set one. Unknown values are ignored. Only read in dev builds
 * (see mountSession); it is not part of the title screen, the lobby or the wire format.
 */
export function parseAiStyleParams(search: string): Partial<Record<Team, AiStyle>> | null {
  const p = new URLSearchParams(search);
  const both = p.get('aistyle');
  const home = p.get('aistylehome') ?? both;
  const away = p.get('aistyleaway') ?? both;
  const out: Partial<Record<Team, AiStyle>> = {};
  if (isAiStyle(home)) out.home = home;
  if (isAiStyle(away)) out.away = away;
  return out.home || out.away ? out : null;
}

/** Pause toggles (play and spectate). */
const PAUSE_KEYS: ReadonlySet<string> = new Set(['Escape', 'KeyP']);

/** Spectate debug overlay toggle (spectate only). */
const OVERLAY_KEY = 'KeyO';

/** Speed hotkeys while spectating. */
const SPEED_KEYS: Readonly<Record<string, SpectateSpeed>> = {
  Digit1: 1,
  Digit2: 2,
  Digit4: 4,
  Digit8: 8,
};

export interface Engine {
  createMatch(preset: MatchPreset, setup?: Partial<Omit<MatchSetup, 'preset'>>): MatchState;
  stepMatch(state: MatchState, human: Intent, cpu: ReadonlyMap<number, Intent>): void;
  buildCpuIntents(state: Readonly<MatchState>, opts?: CpuOptions): ReadonlyMap<number, Intent>;
}

type Listenable = {
  addEventListener(type: string, fn: (e: Event) => void): void;
  removeEventListener(type: string, fn: (e: Event) => void): void;
};

export interface SessionEnv {
  window: Listenable;
  document: Listenable & { readonly hidden: boolean };
  requestFrame(cb: (now: number) => void): number;
  cancelFrame(id: number): void;
  random(): number;
}

export interface SessionDeps {
  engine: Engine;
  input: InputHandle;
  mountCourt(host: HTMLElement): CourtView;
  mountScreens(host: HTMLElement, actions: ScreenActions): ScreenView;
  /** Play Online: mount the online app into `host`; returns its teardown. Omit to hide the landing button. */
  online?(host: HTMLElement, options: { exit(): void; joinCode?: string }): () => void;
  /** Sound (presentation only): told what is on screen every frame. Omit for silence. */
  audio?: { update(view: AudioView): void; reset(): void };
}

export interface SessionOptions {
  /** Start straight into AI-vs-AI (from URL params). */
  spectate?: SpectateRequest | null;
  /** Open Play Online straight into joining this room code (from ?join=CODE). */
  joinCode?: string | null;
  /** Dev/internal AI styles (from ?aistyle=); spectate uses both teams, solo play only the AI opponent. */
  aiStyles?: Partial<Record<Team, AiStyle>> | null | (() => Partial<Record<Team, AiStyle>> | null);
}

export interface SessionHandle {
  readonly screen: Screen;
  readonly state: MatchState | null;
  readonly context: ScreenContext;
  start(options?: { difficulty?: Difficulty }): void;
  watch(options?: { home?: Difficulty; away?: Difficulty }): void;
  /** Fresh match in the same mode with the same levels and a new seed (paused or result). */
  restart(): void;
  /** Abandon the match and return to the landing screen. */
  setup(): void;
  /** Open Play Online (menu, or straight into joining `joinCode`). Landing screen only. */
  playOnline(joinCode?: string): void;
  setSpeed(speed: SpectateSpeed): void;
  /** Toggle the spectate debug overlay (ignored outside spectate). */
  toggleOverlay(): void;
  resume(): void;
  pause(reason?: PauseReason): void;
  destroy(): void;
}

export function createSession(
  host: HTMLElement,
  deps: SessionDeps,
  env: SessionEnv,
  options: SessionOptions = {},
): SessionHandle {
  const { engine, input } = deps;
  // Dev/internal AI styles; absent in production, so the engine calls below stay unchanged. A function is read at
  // each match start (the DEV menu's setting can change between matches).
  const aiStylesNow = (): Partial<Record<Team, AiStyle>> | null =>
    (typeof options.aiStyles === 'function' ? options.aiStyles() : options.aiStyles) ?? null;

  let screen: Screen = 'landing';
  let state: MatchState | null = null;
  let mode: SessionMode = 'play';
  let speed: SpectateSpeed = options.spectate?.speed ?? 1;
  let difficulty: Difficulty = DEFAULT_DIFFICULTY;
  let sides: Record<Team, Difficulty> = { home: TEAMMATE_DIFFICULTY, away: DEFAULT_DIFFICULTY };
  let pauseReason: PauseReason = 'user';
  let overlay = false;
  let accumulator = 0;
  let lastFrame: number | null = null;
  let frameId: number | null = null;
  let destroyed = false;

  // Interpolation: positions before the latest tick, updated in place.
  const prevAthletes = new Map<number, Vec>();
  const prevBall: Vec = { x: 0, y: 0 };
  const renderFrame: RenderFrame = { alpha: 0, prev: { athletes: prevAthletes, ball: prevBall } };

  const capturePrev = (): void => {
    if (!state) return;
    for (const a of state.athletes) {
      const p = prevAthletes.get(a.id);
      if (p) {
        p.x = a.position.x;
        p.y = a.position.y;
      } else {
        prevAthletes.set(a.id, { x: a.position.x, y: a.position.y });
      }
    }
    prevBall.x = state.ball.position.x;
    prevBall.y = state.ball.position.y;
  };

  const resetClock = (): void => {
    accumulator = 0;
    lastFrame = null;
  };

  const context = (): ScreenContext => {
    const ctx: ScreenContext = { mode, speed: mode === 'spectate' ? speed : 1, difficulty };
    if (screen === 'paused') ctx.pauseReason = pauseReason;
    if (mode === 'spectate' && overlay) ctx.debugOverlay = true;
    return ctx;
  };

  const render = (): void => {
    if (state) {
      renderFrame.alpha = screen === 'match' ? Math.min(accumulator / STEP_MS, 0.999) : 0;
      renderFrame.spectate = mode === 'spectate';
      renderFrame.debug = mode === 'spectate' && overlay;
      court.render(state, renderFrame);
    }
    screens.render(screen, state, context());
    // Play Online drives the audio itself while it owns the host.
    if (deps.audio && !onlineTeardown) {
      deps.audio.update({
        scene: screen === 'landing' ? 'menu' : screen,
        state,
        localSide: mode === 'play' ? 'home' : null,
        speed: mode === 'spectate' ? speed : 1,
      });
    }
  };

  const actions: ScreenActions = {
    start: (o) => handle.start(o),
    resume: () => handle.resume(),
    watch: (o) => handle.watch(o),
    restart: () => handle.restart(),
    setup: () => handle.setup(),
    ...(deps.online ? { playOnline: () => handle.playOnline() } : {}),
  };

  // Both views share the host; each appends its own layer (.arena-court, .arena-screens).
  const court = deps.mountCourt(host);
  const screens = deps.mountScreens(host, actions);

  // Play Online takes over the host while active; the solo layers are hidden, not destroyed.
  let onlineTeardown: (() => void) | null = null;
  const enterOnline = (joinCode?: string): void => {
    if (destroyed || screen !== 'landing' || onlineTeardown || !deps.online) return;
    const layers = Array.from(host.children) as HTMLElement[];
    for (const el of layers) el.style.setProperty('display', 'none');
    deps.audio?.reset();
    onlineTeardown = deps.online(host, {
      ...(joinCode !== undefined ? { joinCode } : {}),
      exit: () =>
        void Promise.resolve().then(() => {
          onlineTeardown?.();
          onlineTeardown = null;
          deps.audio?.reset();
          for (const el of layers) el.style.removeProperty('display');
          screen = 'landing';
          render();
        }),
    });
  };

  const finish = (): void => {
    screen = 'result';
    input.setPlaying(false);
    resetClock();
    capturePrev();
  };

  const stepOnce = (s: MatchState): void => {
    if (mode === 'spectate') {
      const cpu = engine.buildCpuIntents(s, { controlHome: true });
      engine.stepMatch(s, cpu.get(s.controlledId.home ?? -1) ?? IDLE, cpu);
    } else {
      engine.stepMatch(s, input.sample(), engine.buildCpuIntents(s));
      // Report the controlled athlete: exhaustion or a change of athlete (pass, switch, keeper hand-off) ends a latched sprint.
      const me = s.athletes.find((a) => a.id === s.controlledId.home);
      if (me) input.noteControlled(me.id, me.stamina);
    }
  };

  const advance = (now: number): void => {
    if (screen !== 'match' || !state || env.document.hidden) {
      lastFrame = null;
      return;
    }
    if (lastFrame === null) {
      lastFrame = now;
      return;
    }
    const delta = Math.min(Math.max(now - lastFrame, 0), MAX_FRAME_MS);
    lastFrame = now;
    accumulator += delta;
    const ticksPerStep = mode === 'spectate' ? speed : 1;
    let steps = 0;
    while (accumulator >= STEP_MS - STEP_EPSILON && steps < MAX_TICKS_PER_FRAME) {
      accumulator = Math.max(accumulator - STEP_MS, 0);
      steps += 1;
      capturePrev();
      let kickedOff = false;
      for (let i = 0; i < ticksPerStep; i++) {
        const before = state.phase;
        stepOnce(state);
        if (state.phase === 'finished') {
          finish();
          return;
        }
        if (before === 'goal' && state.phase === 'playing') kickedOff = true;
      }
      if (kickedOff) capturePrev();
    }
    if (steps === MAX_TICKS_PER_FRAME) accumulator = Math.min(accumulator, STEP_MS);
  };

  const frame = (now: number): void => {
    frameId = null;
    if (destroyed) return;
    advance(now);
    render();
    frameId = env.requestFrame(frame);
  };

  const begin = (next: SessionMode, levels: Record<Team, Difficulty>): void => {
    mode = next;
    sides = levels;
    // Dev only: the style rides in the match state (omitted when standard). Solo: only the AI opponent takes it.
    const aiStyles = aiStylesNow();
    const style: Record<Team, AiStyle> | null = aiStyles
      ? { home: next === 'spectate' ? aiStyles.home ?? 'standard' : 'standard', away: aiStyles.away ?? 'standard' }
      : null;
    state = engine.createMatch(pickPreset(env.random), {
      difficulty: levels,
      ...(style ? { aiStyle: style } : {}),
      seed: randomSeed(env.random),
    });
    screen = 'match';
    resetClock();
    capturePrev();
    input.setPlaying(mode === 'play');
    render();
  };

  const onHide = (): void => handle.pause('blur');
  const onVisibility = (): void => {
    if (env.document.hidden) handle.pause('blur');
  };
  const onKeyDown = (e: Event): void => {
    const k = e as KeyboardEvent;
    if (k.ctrlKey || k.metaKey || k.altKey) return;
    if (PAUSE_KEYS.has(k.code)) {
      if (k.repeat) return;
      if (screen === 'match') {
        k.preventDefault?.();
        handle.pause('user');
      } else if (screen === 'paused') {
        k.preventDefault?.();
        handle.resume();
      }
      return;
    }
    if (mode === 'spectate' && (screen === 'match' || screen === 'paused') && k.code === OVERLAY_KEY && !k.repeat) {
      handle.toggleOverlay();
      return;
    }
    if (mode !== 'spectate' || screen !== 'match') return;
    const next = SPEED_KEYS[k.code];
    if (next) handle.setSpeed(next);
  };

  const handle: SessionHandle = {
    get screen() {
      return screen;
    },
    get state() {
      return state;
    },
    get context() {
      return context();
    },
    playOnline: (joinCode) => enterOnline(joinCode),
    start(o = {}): void {
      if (destroyed || screen === 'match' || screen === 'paused') return;
      if (o.difficulty) difficulty = o.difficulty;
      begin('play', { home: TEAMMATE_DIFFICULTY, away: difficulty });
    },
    watch(o = {}): void {
      if (destroyed || screen === 'match' || screen === 'paused') return;
      begin('spectate', { home: o.home ?? difficulty, away: o.away ?? difficulty });
    },
    restart(): void {
      if (destroyed || (screen !== 'paused' && screen !== 'result')) return;
      begin(mode, sides);
    },
    setup(): void {
      if (destroyed || screen === 'landing') return;
      state = null;
      mode = 'play';
      screen = 'landing';
      resetClock();
      input.setPlaying(false);
      render();
    },
    toggleOverlay(): void {
      if (destroyed || mode !== 'spectate') return;
      overlay = !overlay;
      render();
    },
    setSpeed(next: SpectateSpeed): void {
      if (!(SPECTATE_SPEEDS as readonly number[]).includes(next)) return;
      speed = next;
    },
    resume(): void {
      if (destroyed || screen !== 'paused') return;
      screen = 'match';
      resetClock();
      capturePrev();
      input.setPlaying(mode === 'play');
      render();
    },
    pause(reason: PauseReason = 'user'): void {
      if (destroyed || screen !== 'match') return;
      pauseReason = reason;
      screen = 'paused';
      resetClock();
      capturePrev();
      input.setPlaying(false);
      render();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      onlineTeardown?.();
      onlineTeardown = null;
      if (frameId !== null) env.cancelFrame(frameId);
      env.window.removeEventListener('blur', onHide);
      env.window.removeEventListener('keydown', onKeyDown);
      env.document.removeEventListener('visibilitychange', onVisibility);
      input.destroy();
      court.destroy();
      screens.destroy();
    },
  };

  env.window.addEventListener('blur', onHide);
  env.window.addEventListener('keydown', onKeyDown);
  env.document.addEventListener('visibilitychange', onVisibility);
  if (options.spectate) {
    handle.watch({ home: options.spectate.home, away: options.spectate.away });
  } else {
    render();
  }
  if (options.joinCode && deps.online) enterOnline(options.joinCode);
  frameId = env.requestFrame(frame);
  return handle;
}

/** Real browser wiring. Returns a teardown function. */
export function mountSession(host: HTMLElement): () => void {
  const win = host.ownerDocument.defaultView ?? window;
  const audio = createAudioSystem(win);
  const sound = (variant: 'compact' | 'full') => mountSoundControls(host.ownerDocument, audio.engine, variant);
  const session = createSession(
    host,
    {
      engine: { createMatch, stepMatch, buildCpuIntents },
      input: mountInput(win),
      mountCourt,
      mountScreens: (h, a) => mountScreens(h, a, { sound }),
      online: (h, o) =>
        mountOnlineApp(h, { ...o, audio, mountUi: (h, a) => mountOnline(h, a, { sound: () => sound('compact') }) }),
      audio,
    },
    {
      window: win,
      document: host.ownerDocument,
      requestFrame: (cb) => win.requestAnimationFrame(cb),
      cancelFrame: (id) => win.cancelAnimationFrame(id),
      random: () => Math.random(),
    },
    {
      spectate: parseSpectateParams(win.location.search),
      joinCode: new URLSearchParams(win.location.search).get('join'),
      // DEV MODE builds only (dev server, staging): the attacking-monster style is internal and not offered in
      // production. ?aistyle= wins; otherwise the DEV menu's "AI style" setting, read at each match start.
      aiStyles: __DEV_MODE__ ? () => parseAiStyleParams(win.location.search) ?? devAiStyles(win) : null,
    },
  );
  // Dev-only read access for scripted browser checks; stripped from production builds.
  if (import.meta.env.DEV) {
    (win as unknown as { __arena?: SessionHandle }).__arena = session;
  }
  return () => {
    session.destroy();
    audio.destroy();
  };
}
