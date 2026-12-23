// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioCore, audioCore, GESTURES, installAudioCore, resetAudioCoreForTests } from './core';
import { AudioEngine } from './engine';
import { FakeAudioContext, type FakeParam } from './fake-audio';
import { AUDIO_SETTINGS_KEY } from './settings';
import { createAudioSystem } from './index';
import { PRESETS, TICKS_PER_SECOND } from '../game/config';
import { createMatch } from '../game/match';
import { ConfirmedAudio } from '../online/confirmed-audio';

// The audio core's state machine against a fake AudioContext: autoplay allowed or not, suspended until the Nth
// gesture, a rejected resume, Safari's 'interrupted', silent output, a closed context, mute, and dev hot reloads.

let contexts: FakeAudioContext[] = [];
let lines: string[] = [];
/** How the next AudioContext starts: 'running' = the browser allows audio without a gesture. */
let startState: 'suspended' | 'running' = 'suspended';
let setup: (c: FakeAudioContext) => void = () => {};

class TestContext extends FakeAudioContext {
  constructor() {
    super();
    this.state = startState;
    // Not allowed to autoplay: the core's pre-gesture resume() (call 1) is refused, as in Chrome.
    if (startState === 'suspended') this.resumeAllowedFrom = 2;
    setup(this);
    contexts.push(this);
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const make = (opts: { mode?: 'on' | 'off' } = {}) =>
  installAudioCore(window, { mode: opts.mode ?? 'on', log: (l) => lines.push(l), hintDelayMs: 100 });
const gesture = async (type = 'pointerdown') => {
  window.dispatchEvent(new Event(type));
  await flush();
};
const hint = () => document.querySelector<HTMLElement>('[data-audio-hint]');
const hintShown = () => !!hint() && !hint()!.hidden;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  contexts = [];
  lines = [];
  startState = 'suspended';
  setup = () => {};
  localStorage.clear();
  (window as unknown as { AudioContext: unknown }).AudioContext = TestContext;
  window.fetch = vi.fn(async () => new Response(new ArrayBuffer(8))) as unknown as typeof fetch;
});

afterEach(() => {
  resetAudioCoreForTests(window);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('audio core (main chunk)', () => {
  it('off (automation, ?audio=off): no context, no listeners, no hint', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const core = make({ mode: 'off' });
    vi.advanceTimersByTime(1000);
    expect(core.phase).toBe('off');
    expect(contexts).toHaveLength(0);
    expect(add.mock.calls.filter(([t]) => (GESTURES as readonly string[]).includes(t as string))).toHaveLength(0);
    expect(hint()).toBeNull();
    add.mockRestore();
  });

  it('autoplay allowed: the menu music starts with no gesture, output is verified, no hint', async () => {
    startState = 'running';
    const core = make();
    await flush();
    expect(hintShown()).toBe(false);
    expect(contexts).toHaveLength(1);
    expect(core.diag().music.track).toBe('menu');
    expect(contexts[0]!.started.length).toBeGreaterThan(0); // notes scheduled at once
    vi.advanceTimersByTime(50);
    expect(core.phase).toBe('verified');
    expect(core.diag().startedBy).toBe('autoplay');
    vi.advanceTimersByTime(500);
    expect(hintShown()).toBe(false);
    expect(lines.some((l) => /running without a gesture/.test(l))).toBe(true);
  });

  it('autoplay not allowed: locked with a hint; the first gesture starts music and hides the hint', async () => {
    const core = make();
    await flush();
    expect(hintShown()).toBe(false); // not at load: only after the delay (no flash if audio starts a moment later)
    vi.advanceTimersByTime(50);
    expect(hintShown()).toBe(false);
    expect(core.phase === 'locked' || core.phase === 'starting').toBe(true);
    expect(contexts[0]!.started).toHaveLength(0); // nothing sounds before a gesture
    vi.advanceTimersByTime(150);
    expect(hintShown()).toBe(true);
    expect(hint()!.textContent).toMatch(/Click anywhere to enable sound/);
    await gesture('pointerdown');
    expect(core.diag().contextState).toBe('running');
    expect(core.diag().music.track).toBe('menu');
    vi.advanceTimersByTime(40);
    expect(core.phase).toBe('verified');
    expect(hintShown()).toBe(false);
    expect(core.diag().startedBy).toBe('pointerdown');
  });

  it('a context that stays suspended until the 3rd gesture: every gesture retries until it runs', async () => {
    setup = (c) => (c.resumeAllowedFrom = 4); // the load attempt + 2 refused gestures, then the 3rd gesture works
    const core = make();
    await flush();
    await gesture('keydown');
    vi.advanceTimersByTime(10);
    expect(core.phase).not.toBe('verified');
    await gesture('mousedown');
    expect(core.diag().contextState).not.toBe('running');
    await gesture('click');
    expect(core.diag().contextState).toBe('running');
    vi.advanceTimersByTime(40);
    expect(core.phase).toBe('verified');
    expect(core.diag().resumeCalls).toBeGreaterThanOrEqual(4);
  });

  it('a rejected resume() is recorded and the next gesture still works', async () => {
    setup = (c) => (c.rejectResumes = 2); // the load attempt and the first gesture are rejected
    const core = make();
    await flush();
    await gesture();
    expect(core.diag().resumeRejections).toBe(2);
    expect(core.diag().lastError).toMatch(/NotAllowedError/);
    expect(lines.some((l) => /ERROR resume\(\) rejected/.test(l))).toBe(true);
    await gesture();
    expect(core.diag().contextState).toBe('running');
  });

  it("Safari's 'interrupted' after running: back to locked, hint and gesture listeners return, a gesture recovers", async () => {
    const core = make();
    await flush();
    await gesture();
    vi.advanceTimersByTime(200);
    expect(core.phase).toBe('verified');
    contexts[0]!.setState('interrupted');
    expect(core.phase).toBe('locked');
    expect(hintShown()).toBe(true);
    await gesture('touchend');
    expect(core.diag().contextState).toBe('running');
    vi.advanceTimersByTime(40);
    expect(core.phase).toBe('verified');
  });

  it('running but nothing comes out: "silent" after 2.5 s, hint shown; the next gesture restarts music and verifies', async () => {
    setup = (c) => (c.outputPeak = 0);
    const core = make();
    await flush();
    await gesture();
    vi.advanceTimersByTime(3000);
    expect(core.phase).toBe('silent');
    expect(hintShown()).toBe(true);
    contexts[0]!.outputPeak = 0.05;
    await gesture('keydown');
    vi.advanceTimersByTime(40);
    expect(core.phase).toBe('verified');
  });

  it('Music off and nothing audible: the hint still goes away the moment the context runs', async () => {
    localStorage.setItem(AUDIO_SETTINGS_KEY, JSON.stringify({ musicMuted: true }));
    setup = (c) => (c.outputPeak = 0);
    const core = make();
    await flush();
    vi.advanceTimersByTime(150);
    expect(hintShown()).toBe(true);
    await gesture('keydown');
    expect(core.diag().contextState).toBe('running');
    expect(hintShown()).toBe(false);
    vi.advanceTimersByTime(3000); // nothing to verify (no music expected): not "silent", no hint
    expect(core.phase).toBe('running');
    expect(hintShown()).toBe(false);
  });

  it('the game attaching does not restart the menu loop the core is already playing', async () => {
    startState = 'running';
    const core = make();
    await flush();
    const player = core.musicPlayer()!;
    const set = vi.spyOn(player, 'set');
    const engine = new AudioEngine({ core, storage: null, timers: { setInterval: () => 0, clearInterval: () => {} } });
    engine.unlock();
    expect(set.mock.calls.some(([track]) => track === null)).toBe(false);
    expect(core.diag().music.track).toBe('menu');
    set.mockRestore();
    engine.music(null, false); // an explicit stop (debug panel) still stops it
    expect(core.diag().music.track).toBeNull();
  });

  it('muted in saved settings: runs, nothing to verify, no hint', async () => {
    localStorage.setItem(AUDIO_SETTINGS_KEY, JSON.stringify({ muted: true }));
    startState = 'running';
    const core = make();
    await flush();
    vi.advanceTimersByTime(500);
    expect(core.phase).toBe('muted');
    expect(hintShown()).toBe(false);
  });

  it('one core per page, kept across dev hot reloads; a closed context is replaced', async () => {
    startState = 'running';
    const a = make();
    expect(make()).toBe(a);
    expect(audioCore(window)).toBe(a);
    const first = a.context()!;
    await (first as unknown as FakeAudioContext).close();
    const second = a.context()!;
    expect(second).not.toBe(first);
    expect(a.diag().contexts).toBe(2);
    expect(lines.some((l) => /previous context was closed/.test(l))).toBe(true);
  });

  it('keeps the confirmed motif gate but schedules against the replacement context clock', async () => {
    startState = 'running';
    const core = make();
    await flush();
    core.setMusic('match', false);
    const first = contexts[0]!;
    first.currentTime = 5;
    core.motif('kickoff', 2920);
    await first.close();
    core.context();
    const second = contexts[1]!;
    second.currentTime = 1;
    expect(core.react('halfway', 3, 2979)).toBe(false);
    const before = second.started.length;
    expect(core.react('halfway', 3, 2980)).toBe(true);
    expect(second.started[before]!.at).toBeCloseTo(1.035, 5);
  });

  it('drops both the interrupted opener and current voice when replacing the graph', async () => {
    startState = 'running';
    const core = make();
    await flush();
    core.setMusic('match', false);
    const first = contexts[0]!;
    first.currentTime = 5;
    const sfx = core.buses()!.sfx;
    const voice = () => first.nodes.filter(n => n.outputs.includes(sfx)).at(-1)!.gain as FakeParam;
    expect(core.react('halfway')).toBe(true);
    const opener = voice();
    core.stopReaction('shot');
    expect(core.react('miss')).toBe(true);
    const miss = voice();
    await first.close();
    core.context();
    core.stopReaction();
    expect(opener.history).toEqual([1, 0]);
    expect(miss.history).toEqual([]);
  });

  it('the game engine adopts the core context and never closes it (session teardown, hot reload)', async () => {
    startState = 'running';
    const core = make();
    await flush();
    const engine = new AudioEngine({ core, storage: null, timers: { setInterval: () => 0, clearInterval: () => {} } });
    engine.unlock();
    expect(engine.status).toBe('running');
    expect(core.diag().music.controller).toBe('game');
    engine.music('match', false);
    expect(core.diag().music.track).toBe('match');
    engine.destroy();
    expect(contexts[0]!.state).toBe('running');
    expect(core.diag().music.controller).toBe('core');
    expect(core.diag().music.track).toBe('menu');
    const again = new AudioEngine({ core, storage: null, timers: { setInterval: () => 0, clearInterval: () => {} } });
    again.unlock();
    expect(again.status).toBe('running');
    expect(contexts).toHaveLength(1);
  });

  it('Test sound plays through the output even at zero volume, and the summary reads well', async () => {
    localStorage.setItem(AUDIO_SETTINGS_KEY, JSON.stringify({ master: 0 }));
    const core = make();
    await flush();
    await gesture();
    const before = contexts[0]!.started.length;
    core.testSound();
    expect(contexts[0]!.started.length).toBeGreaterThan(before);
    expect(core.summary()).toMatch(/phase .* · first gesture \d+ ms after load · running \+\d+ ms/);
  });

  it('logs one concise line per transition', async () => {
    const core = make();
    await flush();
    await gesture('keydown');
    vi.advanceTimersByTime(50);
    expect(core.phase).toBe('verified');
    expect(lines.every((l) => l.startsWith('[audio] ') && !l.includes('\n'))).toBe(true);
    expect(lines.join('\n')).toMatch(/context created \(suspended\)[\s\S]*first gesture: keydown[\s\S]*running[\s\S]*sound is coming out/);
  });

  it('class is constructible directly (no singleton) for isolated use', () => {
    const c = new AudioCore(window, { mode: 'off', log: () => {} });
    expect(c.phase).toBe('off');
  });
});

it('event music follows the music bus and never replays suppressed events', async () => {
  startState = 'running';
  const core = make();
  await flush();
  core.setMusic('match', false);
  const ctx = contexts[0]!;
  const music = core.buses()!.music;
  const sfx = core.buses()!.sfx;
  const oldSfx = sfx.gain.value;
  const settings = { master: 0.8, music: 0.25, sfx: 0.9, muted: false, musicMuted: false };
  core.applySettings(settings);
  core.motif('kickoff');
  const phrase = ctx.nodes.filter((n) => n.outputs.includes(music)).at(-1) as unknown as GainNode;
  expect(music.gain.value).toBeCloseTo(0.2);
  const count = ctx.sources;
  core.applySettings({ ...settings, musicMuted: true });
  expect(phrase.gain.value).toBe(0);
  expect(music.gain.value).toBe(0);
  expect(sfx.gain.value).toBe(oldSfx);
  core.motif('goal');
  core.applySettings({ ...settings, music: 0 });
  core.motif('countdown');
  core.applySettings(settings);
  expect(ctx.sources).toBe(count);
  core.motif('goal');
  expect(ctx.sources).toBe(count + 4);
});

it('announcer follows SFX, cancels on pause or goal and stays separate from event music', async () => {
  startState = 'running';
  const core = make();
  await flush();
  const ctx = contexts[0]!;
  core.setMusic('match', false);
  const sfx = core.buses()!.sfx;
  const voice = () => ctx.nodes.filter((node) => node.outputs.includes(sfx)).at(-1) as unknown as GainNode;
  const settings = { master: 0.8, music: 0.55, sfx: 0.5, muted: false, musicMuted: true };
  core.applySettings(settings);
  const count = ctx.sources;
  core.react('miss');
  expect(ctx.sources).toBe(count + 4);
  expect(ctx.started.at(-4)!.at).toBeCloseTo(0.14);
  expect(sfx.gain.value).toBeCloseTo(0.4);
  const miss = voice();
  core.motif('goal');
  expect(miss.gain.value).toBe(0);
  core.react('block');
  expect(ctx.sources).toBe(count + 4);
  ctx.currentTime = 2;
  core.react('block');
  expect(ctx.sources).toBe(count + 8);
  const block = voice();
  core.setMusic('menu', false);
  expect(block.gain.value).toBe(0);
  core.setMusic('match', false);
  core.applySettings({ ...settings, sfx: 0 });
  core.react('miss');
  core.applySettings({ ...settings, muted: true });
  core.react('block');
  core.applySettings({ ...settings, musicMuted: false });
  expect(ctx.sources).toBe(count + 8);
  core.motif('kickoff');
  expect(ctx.sources).toBe(count + 11);
});

it('alternates two takes per outcome and fades on SFX mute', async () => {
  startState = 'running';
  const core = make();
  await flush();
  const ctx = contexts[0]!;
  core.setMusic('match', false);
  const { sfx } = core.buses()!;
  for (const kind of ['miss', 'block'] as const) {
    const takes = Array.from({ length: 3 }, () => {
      const before = ctx.started.length;
      core.react(kind);
      return ctx.started.slice(before).map((s) => s.at);
    });
    expect(takes[0]![0]).toBeCloseTo(0.14);
    expect(takes[0]).not.toEqual(takes[1]);
    expect(takes[0]).toEqual(takes[2]);
  }
  const active = ctx.nodes.filter((n) => n.outputs.includes(sfx)).at(-1)!;
  const settings = { master: 0.8, music: 0.55, sfx: 0, muted: false, musicMuted: false };
  core.applySettings(settings);
  expect((active.gain as unknown as FakeParam).history).toEqual([1, 0]);
  const before = ctx.sources;
  core.react('block');
  core.applySettings({ ...settings, sfx: 0.9, muted: true });
  core.react('miss');
  expect(ctx.sources).toBe(before);
});

it('defaults to event-only match music and Theatrical, protecting the opening motif for one second', async () => {
  startState = 'running';
  const core = make();
  await flush();
  const ctx = contexts[0]!;
  const count = ctx.sources;
  core.setMusic('match', false);
  expect(ctx.sources).toBe(count);
  expect(core.announcing).toBe(true);
  core.motif('kickoff');
  expect(ctx.sources).toBe(count + 3);
  ctx.currentTime = 0.999;
  expect(core.react('miss')).toBe(false);
  ctx.currentTime = 1;
  expect(core.react('miss')).toBe(true);
  expect(ctx.started.slice(-4).map((n) => Math.round(n.at * 1000))).toEqual([1140, 1208, 1285, 1389]);
  core.setMusic('menu', false);
  expect(core.react('block')).toBe(false);
});

it('accepts halfway on the same confirmed tick despite different audio clocks after kickoff', async () => {
  startState = 'running';
  const core = make();
  const audio = createAudioSystem(window, 'on');
  await flush();
  const ctx = contexts[0]!;
  const react = vi.spyOn(core, 'react');
  // Five 54-tick goal stoppages put halfway at 2970, during the kickoff motif.
  const replay = (skew: number) => {
    audio.reset();
    const start = ctx.currentTime + 2;
    const accepted: string[] = [];
    const notes: number[] = [];
    const playback = new ConfirmedAudio(view => {
      const before = ctx.started.length;
      react.mockClear();
      audio.update(view);
      if (react.mock.results[0]?.value) {
        accepted.push(view.state!.tick + ':' + react.mock.calls[0]![0]);
        notes.push(ctx.started[before]!.at - start);
      }
    });
    const line = { presentationTick: 2919, knownThrough: () => line.presentationTick, savedState: () => undefined };
    for (let tick = 2919; tick <= 2983; tick++) {
      const state = createMatch(PRESETS[0]!, { seed: 3 });
      state.tick = line.presentationTick = tick;
      state.ticksRemaining = 2700 + 2970 - tick;
      if (tick === 2920) state.events = [{ tick, type: 'kickoff', athleteId: null, team: null, x: 480, y: 270 }];
      ctx.currentTime = start + (tick - 2920) / TICKS_PER_SECOND + (tick >= 2970 ? skew : 0);
      playback.update({ scene: 'match', state }, line);
    }
    return { accepted, notes };
  };
  try {
    // The last client has already played a full second by tick 2979.
    const clients = [replay(-0.005), replay(0.005), replay(0.025)];
    expect(clients.map(c => c.accepted)).toEqual([['2980:halfway'], ['2980:halfway'], ['2980:halfway']]);
    expect(clients[0]!.notes[0]).toBeCloseTo(1.035, 5);
    expect(clients[1]!.notes[0]).toBeCloseTo(1.040, 5);
    expect(clients[2]!.notes[0]).toBeCloseTo(1.060, 5);
  } finally {
    audio.destroy();
  }
});

it.each([['halfway', 0.035], ['counter', 0.045], ['tackle', 0.15]] as const)(
  '%s follows SFX mute, leaves the impact clear and yields to event music',
  async (kind, offset) => {
    startState = 'running';
    const core = make();
    await flush();
    const ctx = contexts[0]!;
    core.setMusic('match', false);
    const settings = { master: 0.8, music: 0.55, sfx: 0.9, muted: false, musicMuted: true };
    core.applySettings({ ...settings, sfx: 0 });
    expect(core.react(kind)).toBe(false);
    core.applySettings({ ...settings, muted: true });
    expect(core.react(kind)).toBe(false);
    core.applySettings(settings);
    const before = ctx.started.length;
    expect(core.react(kind)).toBe(true);
    expect(ctx.started[before]!.at).toBeCloseTo(offset, 4);
    const voice = ctx.nodes.filter((n) => n.outputs.includes(core.buses()!.sfx)).at(-1)!;
    core.motif('goal');
    expect((voice.gain as FakeParam).history).toEqual([1, 0]);
    expect(core.react(kind)).toBe(false);
    ctx.currentTime = 2;
    core.setMusic('menu', false);
    expect(core.react(kind)).toBe(false);
  },
);

it.each([[0, 121], [1, 152], [2, 106]] as const)('halfway take %i survives a shot until %i ms, but yields to a goal', async (seed, end) => {
  startState = 'running';
  const core = make();
  await flush();
  const ctx = contexts[0]!;
  core.setMusic('match', false);
  ctx.currentTime = 10;
  expect(core.react('halfway', seed)).toBe(true);
  const bus = ctx.nodes.filter(n => n.outputs.includes(core.buses()!.sfx)).at(-1)!;
  const gain = bus.gain as AudioParam;
  const ramp = vi.spyOn(gain, 'linearRampToValueAtTime');
  const cancel = vi.spyOn(gain, 'cancelScheduledValues');
  ctx.currentTime += 1 / 60;
  core.stopReaction('shot');
  expect(ramp.mock.calls[0]![1]).toBeCloseTo(10 + end / 1000);
  expect(core.react('miss')).toBe(true);
  expect(ramp).toHaveBeenCalledTimes(1);
  core.motif('goal');
  expect(cancel).toHaveBeenCalledWith(ctx.currentTime);
  expect(ramp.mock.calls[1]![1]).toBeCloseTo(ctx.currentTime + 0.012);
});

it.each([['halfway', 3], ['counter', 3], ['tackle', 4]] as const)(
  '%s cycles distinct rhythms and avoids both the previous opener and last take on rematch',
  async (kind, count) => {
    startState = 'running';
    const core = make();
    await flush();
    const ctx = contexts[0]!;
    core.setMusic('match', false);
    const rhythm = (seed: number) => {
      const before = ctx.started.length;
      expect(core.react(kind, seed)).toBe(true);
      return ctx.started.slice(before).map((s) => s.at).join(',');
    };
    const cycle = Array.from({ length: count }, () => rhythm(0));
    expect(new Set(cycle).size).toBe(count);
    core.setMusic('menu', false);
    expect(core.react(kind, count)).toBe(false);
    core.setMusic('match', false);
    const opener = rhythm(count);
    expect(opener).not.toBe(cycle[0]);
    expect(opener).not.toBe(cycle.at(-1));
    expect(rhythm(count)).not.toBe(opener);
  },
);
