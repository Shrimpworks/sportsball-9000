import { beforeEach, describe, expect, it } from 'vitest';
import { COURT, PRESETS, TICKS_PER_SECOND } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { MatchEvent, MatchState } from '../game/types';
import { AudioDirector, bounceIntensity, type AudioOut, type AudioView, type CueId, type CueOptions, type MusicTrack } from './director';

class Recorder implements AudioOut {
  cues: CueId[] = [];
  options: CueOptions[] = [];
  musicCalls: { track: MusicTrack; intense: boolean }[] = [];
  crowdLevel = 0;
  cue(id: CueId, options: CueOptions = {}): void {
    this.cues.push(id);
    this.options.push(options);
  }
  music(track: MusicTrack, intense: boolean): void {
    this.musicCalls.push({ track, intense });
  }
  crowd(level: number): void {
    this.crowdLevel = level;
  }
  get lastMusic() {
    return this.musicCalls.at(-1)!;
  }
  take(): CueId[] {
    const c = this.cues;
    this.cues = [];
    return c;
  }
}

const ev = (type: MatchEvent['type'], tick: number, extra: Partial<MatchEvent> = {}): MatchEvent => ({
  tick,
  type,
  team: 'home',
  athleteId: 1,
  x: 480,
  y: 270,
  ...extra,
});

let out: Recorder;
let d: AudioDirector;
let state: MatchState;

/** Advance the match clock to `tick` (no simulation: the director only reads). */
const at = (tick: number, events: MatchEvent[] = []): MatchState => {
  state.ticksRemaining -= tick - state.tick;
  state.tick = tick;
  state.events.push(...events);
  return state;
};
const solo = (extra: Partial<AudioView> = {}): void => d.update({ scene: 'match', state, localSide: 'home', ...extra });

beforeEach(() => {
  out = new Recorder();
  d = new AudioDirector(out);
  state = createMatch(PRESETS[0]!, { seed: 1 });
});

describe('solo match cues', () => {
  it('opening whistle once, then each event once', () => {
    at(1);
    solo();
    expect(out.take()).toEqual(['whistleKickoff']);
    at(5, [ev('pass', 4), ev('receive', 5, { athleteId: 2 })]);
    solo();
    expect(out.take()).toEqual(['pass', 'receive']);
    solo(); // same frame again: nothing new
    at(6);
    solo();
    expect(out.take()).toEqual([]);
  });

  it('goal: horn + cheer when we score, horn + groan when we concede, cheer for both when spectating', () => {
    at(1);
    solo();
    out.take();
    at(10, [ev('goal', 10, { team: 'home' })]);
    solo();
    expect(out.take()).toEqual(['goalHorn', 'cheer']);
    at(20, [ev('goal', 20, { team: 'away' })]);
    solo();
    expect(out.take()).toEqual(['goalHorn', 'groan']);
    at(30, [ev('goal', 30, { team: 'away' })]);
    d.update({ scene: 'match', state, localSide: null });
    expect(out.take()).toEqual(['goalHorn', 'cheer']);
  });

  it('shot vs keeper clearance, receive, check', () => {
    const keeper = state.athletes.find((a) => a.role === 'keeper')!;
    at(1);
    solo();
    out.take();
    at(4, [ev('shot', 2), ev('shot', 3, { clearance: true, athleteId: keeper.id }), ev('receive', 4, { athleteId: 2 }), ev('check', 4, { athleteId: 3 })]);
    solo();
    expect(out.take()).toEqual(['shot', 'clearance', 'receive', 'check']);
  });

  it('a keeper taking a loose ball is a catch; a pass to the keeper is just a receive', () => {
    const keeper = state.athletes.find((a) => a.role === 'keeper')!;
    at(1);
    state.ball.carrierId = null;
    solo();
    out.take();
    at(2);
    state.ball.carrierId = keeper.id;
    solo();
    expect(out.take()).toEqual(['keeperCatch']);
    state.ball.carrierId = null;
    at(20);
    solo();
    at(21, [ev('receive', 21, { athleteId: keeper.id })]);
    state.ball.carrierId = keeper.id;
    solo();
    expect(out.take()).toEqual(['receive']);
  });

  it('spectating above 2x keeps only the big cues', () => {
    at(1);
    d.update({ scene: 'match', state, localSide: null, speed: 4 });
    out.take();
    at(8, [ev('pass', 5), ev('check', 6), ev('goal', 8)]);
    d.update({ scene: 'match', state, localSide: null, speed: 4 });
    expect(out.take()).toEqual(['goalHorn', 'cheer']);
  });

  it('paused: no small cues, menu music, crowd bed off', () => {
    at(1);
    solo();
    expect(out.lastMusic).toEqual({ track: 'match', intense: false });
    expect(out.crowdLevel).toBeGreaterThan(0);
    at(3, [ev('pass', 3)]);
    d.update({ scene: 'paused', state, localSide: 'home' });
    expect(out.take()).not.toContain('pass');
    expect(out.lastMusic.track).toBe('menu');
    expect(out.crowdLevel).toBe(0);
  });

  it('last 10 seconds: one tick per second and the intense music layer', () => {
    at(1);
    solo();
    out.take();
    state.ticksRemaining = 11 * TICKS_PER_SECOND;
    solo();
    expect(out.lastMusic.intense).toBe(false);
    for (let s = 10; s >= 8; s--) {
      state.ticksRemaining = s * TICKS_PER_SECOND;
      state.tick += TICKS_PER_SECOND;
      solo();
    }
    expect(out.take()).toEqual(['tick10', 'tick10', 'tick10']);
    expect(out.lastMusic).toEqual({ track: 'match', intense: true });
  });

  it('full time whistle, then one result jingle from the local side', () => {
    at(1);
    solo();
    out.take();
    state.score = { home: 2, away: 1 };
    state.phase = 'finished';
    at(50, [ev('fullTime', 50, { team: null })]);
    d.update({ scene: 'result', state, localSide: 'home' });
    d.update({ scene: 'result', state, localSide: 'home' });
    expect(out.take()).toEqual(['whistleFullTime', 'win']);
  });

  it('result jingle: lose; spectating a decisive match is a win fanfare; a tie is a draw', () => {
    state.score = { home: 0, away: 3 };
    d.update({ scene: 'result', state, localSide: 'home' });
    expect(out.take()).toEqual(['lose']);
    d.update({ scene: 'menu' });
    d.update({ scene: 'result', state, localSide: null });
    expect(out.take()).toEqual(['win']);
    d.update({ scene: 'menu' });
    state.score = { home: 2, away: 2 };
    d.update({ scene: 'result', state, localSide: 'away' });
    expect(out.take()).toEqual(['draw']);
  });

  it('stamina exhausted cue once, re-armed after recovery', () => {
    const me = state.athletes.find((a) => a.id === state.controlledId.home)!;
    at(1);
    solo();
    out.take();
    me.stamina = 0.02;
    at(2);
    solo();
    at(3);
    solo();
    expect(out.take()).toEqual(['staminaLow']);
    me.stamina = 0.5;
    at(4);
    solo();
    me.stamina = 0.01;
    at(5);
    solo();
    expect(out.take()).toEqual(['staminaLow']);
  });

  it('a free ball reversing direction at speed is a bounce', () => {
    at(1);
    state.ball.carrierId = null;
    state.ball.velocity = { x: 8, y: 1 };
    solo();
    out.take();
    at(2);
    state.ball.velocity = { x: -7, y: 1 };
    solo();
    expect(out.take()).toEqual(['bounce']);
    at(3);
    state.ball.velocity = { x: -6.5, y: 1 };
    solo();
    expect(out.take()).toEqual([]);
  });

  it('wall hits are graded by ball speed: soft, medium, hard', () => {
    expect(bounceIntensity(3)).toBeCloseTo(0.15);
    expect(bounceIntensity(9)).toBeCloseTo(0.7);
    expect(bounceIntensity(14)).toBe(1);
    at(1);
    state.ball.carrierId = null;
    state.ball.velocity = { x: 13, y: 0 };
    solo();
    out.take();
    at(2);
    state.ball.velocity = { x: -12, y: 0 };
    solo();
    expect(out.take()).toEqual(['bounce']);
    expect(out.options.at(-1)!.intensity).toBeCloseTo(1);
  });

  it('a new match (new state object) starts fresh with its own whistle', () => {
    at(1);
    solo();
    out.take();
    state = createMatch(PRESETS[0]!, { seed: 2 });
    at(1);
    solo();
    expect(out.take()).toEqual(['whistleKickoff']);
  });
});

describe('online: confirmed cues only', () => {
  const online = (confirmedTick: number) => d.update({ scene: 'match', state, localSide: 'home', confirmedTick });

  it('the goal horn waits for the confirmed tick and plays once', () => {
    at(1);
    online(1);
    out.take();
    at(40, [ev('goal', 40)]);
    online(30);
    expect(out.take()).toEqual([]);
    online(39);
    expect(out.take()).toEqual([]);
    online(40);
    expect(out.take()).toEqual(['goalHorn', 'cheer']);
    at(45);
    online(45);
    expect(out.take()).toEqual([]);
  });

  it('a predicted goal that a rollback erases never sounds', () => {
    at(1);
    online(1);
    out.take();
    at(40, [ev('goal', 40)]);
    online(35);
    // Rollback: the corrected timeline has no goal at tick 40.
    state.events = state.events.filter((e) => e.type !== 'goal');
    at(42);
    online(42);
    expect(out.take()).toEqual([]);
  });

  it('discards a predicted check and plays only the corrected shot, once across clones', () => {
    at(1);
    online(1);
    out.take();
    at(20, [ev('check', 20)]);
    online(17);
    expect(out.take()).toEqual([]);
    state = structuredClone(state);
    state.events = [];
    at(21, [ev('shot', 19)]);
    online(21);
    state = structuredClone(state);
    online(21);
    expect(out.take()).toEqual(['shot']);
  });

  it('plays separate confirmed releases by the same athlete even in one update', () => {
    at(1);
    online(1);
    out.take();
    at(6, [ev('shot', 4), ev('shot', 6)]);
    online(6);
    online(6);
    expect(out.take()).toEqual(['shot', 'shot']);
  });

  it('keeps stamina, action and crowd cues silent until the corrected clone settles', () => {
    at(1);
    online(1);
    out.take();
    const me = state.athletes.find(a => a.id === state.controlledId.home)!;
    me.stamina = 0.02;
    at(10, [ev('pass', 8), ev('check', 9, { athleteId: 7 }), ev('goal', 10)]);
    online(7);
    expect(out.take()).toEqual([]);
    state = structuredClone(state);
    online(10);
    expect(out.take()).toEqual(['goalHorn', 'cheer', 'pass', 'check', 'staminaLow']);
    state = structuredClone(state);
    online(10);
    expect(out.take()).toEqual([]);
  });

  it('a rematch (new seed) starts fresh even if the tick is similar', () => {
    at(1);
    online(1);
    out.take();
    state = createMatch(PRESETS[0]!, { seed: 99 });
    at(1);
    online(1);
    expect(out.take()).toEqual(['whistleKickoff']);
  });

  it('stale small cues (far behind the predicted tick) are skipped', () => {
    at(1);
    online(1);
    out.take();
    at(60, [ev('pass', 20)]);
    online(30);
    expect(out.take()).toEqual([]);
  });
});

describe('lobby and rematch', () => {
  it('3-2-1 countdown beeps, the last one higher', () => {
    for (const n of [3, 3, 2, 1]) d.update({ scene: 'lobby', countdown: n });
    d.update({ scene: 'lobby', countdown: null });
    expect(out.take()).toEqual(['countBeep', 'countBeep', 'countGo']);
  });

  it('the other player getting ready plays the ready cue once', () => {
    d.update({ scene: 'lobby', peerReady: false });
    d.update({ scene: 'lobby', peerReady: true });
    d.update({ scene: 'lobby', peerReady: true });
    expect(out.take()).toEqual(['ready']);
  });

  it('menu music in menus and the lobby', () => {
    d.update({ scene: 'menu' });
    expect(out.lastMusic.track).toBe('menu');
    d.update({ scene: 'lobby' });
    expect(out.lastMusic.track).toBe('menu');
    expect(out.crowdLevel).toBe(0);
  });
});

describe('event music', () => {
  let phrases: string[];
  beforeEach(() => {
    phrases = [];
    d = new AudioDirector(out, (id) => { if (id) phrases.push(id); });
  });

  function step() {
    stepMatch(state, {}, new Map());
    solo();
    solo(); // repeated render of a tick
  }

  function score(direction: number) {
    for (const a of state.athletes) a.position.y = COURT.height - 20;
    state.ball.carrierId = null;
    state.ball.position = { x: direction > 0 ? COURT.width - 4 : 4, y: COURT.height / 2 };
    state.ball.velocity = { x: direction * 6, y: 0 };
    step();
  }

  it('covers real opening, goals for both sides, post-goal kickoffs and rematch', () => {
    step();
    for (const direction of [1, -1]) {
      score(direction);
      expect(state.phase).toBe('goal');
      for (let i = 0; i < COURT.goalStoppageTicks; i++) step();
      expect(state.phase).toBe('playing');
    }
    expect(state.score).toEqual({ home: 1, away: 1 });
    expect(phrases).toEqual(['kickoff', 'goal', 'kickoff', 'goal', 'kickoff']);
    state = createMatch(PRESETS[0]!, { seed: 2 });
    step();
    expect(phrases.slice(4)).toEqual(['kickoff', 'kickoff']);
  });

  it('fires at ten seconds once even across pause and a clock correction', () => {
    step();
    state.ticksRemaining = 10 * TICKS_PER_SECOND + 1;
    step();
    solo({ scene: 'paused' });
    solo();
    state.ticksRemaining += 1;
    step();
    expect(phrases).toEqual(['kickoff', 'countdown']);
    state.ticksRemaining = 1;
    score(1);
    expect(state.phase).toBe('finished');
    expect(out.cues).toContain('whistleFullTime');
    expect(phrases).toEqual(['kickoff', 'countdown']);
  });

  it('waits for goal confirmation and does not replay on resume', () => {
    solo({ state: at(1), confirmedTick: 1 });
    at(7, [ev('goal', 7)]);
    solo({ confirmedTick: 6 });
    expect(phrases).toEqual(['kickoff']);
    solo({ confirmedTick: 7 });
    solo({ scene: 'paused', confirmedTick: 7 });
    solo({ confirmedTick: 7 });
    expect(phrases).toEqual(['kickoff', 'goal']);
  });

  it('prioritizes a goal on the countdown boundary', () => {
    step();
    state.ticksRemaining = 10 * TICKS_PER_SECOND + 1;
    score(-1);
    for (let i = 0; i < COURT.goalStoppageTicks; i++) step();
    expect(phrases).toEqual(['kickoff', 'goal', 'kickoff']);
  });
});
