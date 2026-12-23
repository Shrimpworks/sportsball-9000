import { describe, expect, it, vi } from 'vitest';
import { AudioEngine, CUE_CAPS, CUE_GAIN, MAX_VOICES, REPEAT_DUCK, SAMPLE_IDS, VARIANTS_KEY, type EngineDeps } from './engine';
import { FakeAudioContext, fakeTimers, memoryStorage } from './fake-audio';
import { AUDIO_SETTINGS_KEY } from './settings';

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(opts: { off?: boolean; storage?: ReturnType<typeof memoryStorage> } = {}) {
  const ctx = new FakeAudioContext();
  const timers = fakeTimers();
  const storage = opts.storage ?? memoryStorage();
  const fetchBytes = vi.fn(async () => new ArrayBuffer(8));
  const deps: EngineDeps = {
    ...(opts.off ? {} : { createContext: () => ctx as unknown as AudioContext }),
    storage,
    fetchBytes,
    timers,
  };
  const engine = new AudioEngine(deps);
  return { engine, ctx, timers, storage, fetchBytes };
}

describe('AudioEngine', () => {
  it('keeps distinct confirmed impacts in one batch while ordinary retriggers stay guarded', async () => {
    const { engine } = setup();
    engine.unlock();
    await flush();
    for (const id of ['shot', 'bounce'] as const) {
      engine.cue(id, { confirmed: true });
      engine.cue(id, { confirmed: true });
      engine.cue(id);
    }
    expect(engine.activeVoices).toBe(4);
  });

  it('makes no AudioContext before the first gesture, then unlocks and starts', async () => {
    const create = vi.fn(() => new FakeAudioContext() as unknown as AudioContext);
    const engine = new AudioEngine({ createContext: create, storage: null, timers: fakeTimers() });
    engine.cue('click');
    expect(create).not.toHaveBeenCalled();
    expect(engine.status).toBe('locked');
    engine.unlock();
    await flush();
    expect(create).toHaveBeenCalledTimes(1);
    expect(engine.status).toBe('running');
    engine.unlock();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('stays locked (and silent) when the browser refuses to resume', async () => {
    const { engine, ctx } = setup();
    ctx.resumable = false;
    engine.unlock();
    await flush();
    expect(engine.status).toBe('locked');
    engine.cue('shot');
    expect(ctx.sources).toBe(0);
  });

  it('off mode (tests, ?audio=off): never creates a context, settings still work', async () => {
    const { engine } = setup({ off: true });
    engine.unlock();
    await flush();
    expect(engine.status).toBe('off');
    engine.toggleMute();
    expect(engine.settings.muted).toBe(true);
  });

  it('plays procedural cues once running; muted drops them; mute persists', async () => {
    const { engine, ctx, storage } = setup();
    engine.unlock();
    await flush();
    engine.cue('shot');
    const after = ctx.sources;
    expect(after).toBeGreaterThan(0);
    engine.toggleMute();
    ctx.currentTime += 1;
    engine.cue('shot');
    expect(ctx.sources).toBe(after);
    expect(JSON.parse(storage.data.get(AUDIO_SETTINGS_KEY)!).muted).toBe(true);
    // A fresh engine on the same storage starts muted.
    expect(new AudioEngine({ storage, timers: fakeTimers() }).settings.muted).toBe(true);
  });

  it('volumes drive the bus gains (master x bus; mute -> 0; music mute only music)', async () => {
    const { engine, ctx } = setup();
    engine.unlock();
    await flush();
    // build() makes the sfx bus, then the music bus, as its first two gain nodes.
    const [sfx, music] = ctx.nodes.filter((n) => n.kind === 'gain') as unknown as { gain: { value: number } }[];
    engine.setSettings({ master: 0.5, sfx: 0.8, music: 0.4 });
    expect(sfx!.gain.value).toBeCloseTo(0.4);
    expect(music!.gain.value).toBeCloseTo(0.2);
    engine.setSettings({ musicMuted: true });
    expect(music!.gain.value).toBe(0);
    expect(sfx!.gain.value).toBeCloseTo(0.4);
    engine.toggleMute();
    expect(sfx!.gain.value).toBe(0);
    const seen: boolean[] = [];
    engine.subscribe((s) => seen.push(s.muted));
    engine.toggleMute();
    expect(seen).toEqual([false]);
    expect(sfx!.gain.value).toBeCloseTo(0.4);
  });

  it('wall-hit and check variants: recommended defaults, picked one plays and is remembered, junk ignored', async () => {
    const storage = memoryStorage({ [VARIANTS_KEY]: '{"bounce":"Z","check":"C"}' });
    const { engine, ctx } = setup({ storage });
    expect(engine.variant('bounce')).toBe('B');
    expect(engine.variant('check')).toBe('C');
    engine.setVariant('bounce', 'A');
    expect(new AudioEngine({ storage, timers: fakeTimers() }).variant('bounce')).toBe('A');
    engine.unlock();
    await flush();
    engine.cue('check');
    expect(ctx.created.oscillator ?? 0).toBe(0); // check variants are noise only
    ctx.currentTime += 1;
    engine.cue('bounce', { intensity: 0.2 });
    ctx.currentTime += 1;
    engine.cue('bounce', { variant: 'C', intensity: 1 });
    expect(engine.activeVoices).toBeGreaterThan(0);
  });

  it('pass: 3 dB quieter, and rapid repeats duck progressively (pass, receive, shot); spaced passes do not', async () => {
    const { engine, ctx } = setup();
    engine.unlock();
    await flush();
    expect(20 * Math.log10(CUE_GAIN.pass!)).toBeCloseTo(-3, 1);
    // Each cue's voice gain is the first gain node it creates.
    const lastVoice = (from: number) => (ctx.nodes.slice(from).find((n) => n.kind === 'gain') as unknown as { gain: { value: number } }).gain.value;
    const play = (id: 'pass' | 'receive' | 'shot', dt: number) => {
      ctx.currentTime += dt;
      const from = ctx.nodes.length;
      engine.cue(id);
      return lastVoice(from);
    };
    const burst = [play('pass', 1), play('pass', 0.08), play('pass', 0.08), play('pass', 0.08)]; // 4 passes in 240 ms
    expect(burst[0]).toBeCloseTo(0.708);
    expect(burst[1]).toBeCloseTo(0.708 * 0.7);
    expect(burst[2]).toBeCloseTo(0.708 * 0.49);
    expect(burst[3]).toBeCloseTo(0.708 * 0.343);
    expect(play('pass', 1)).toBeCloseTo(0.708); // a pass after a pause is full level again
    expect(play('receive', 1)).toBeCloseTo(1);
    expect(play('receive', 0.1)).toBeCloseTo(REPEAT_DUCK.receive!.step);
    expect(play('shot', 1)).toBeCloseTo(0.708);
    expect(play('shot', 0.2)).toBeCloseTo(0.708 * REPEAT_DUCK.shot!.step);
    // The longer retrigger guard for passes: 60 ms later is dropped.
    const n = ctx.nodes.length;
    ctx.currentTime += 1;
    engine.cue('pass');
    const m = ctx.nodes.length;
    ctx.currentTime += 0.06;
    engine.cue('pass');
    expect(ctx.nodes.length).toBe(m);
    expect(m).toBeGreaterThan(n);
  });

  it('caps voices: per cue and overall, and drops machine-gun retriggers', async () => {
    const { engine, ctx } = setup();
    engine.unlock();
    await flush();
    engine.cue('goalHorn');
    ctx.currentTime += 0.1;
    engine.cue('goalHorn');
    expect(engine.activeVoices).toBe(CUE_CAPS.goalHorn);
    engine.cue('pass');
    engine.cue('pass'); // same instant: dropped by the retrigger guard
    expect(engine.activeVoices).toBe(2);
    for (let i = 0; i < 30; i++) {
      ctx.currentTime += 0.05;
      engine.cue(i % 2 ? 'check' : 'bounce');
      engine.cue('receive', { delay: 0.01 });
    }
    expect(engine.activeVoices).toBeLessThanOrEqual(MAX_VOICES);
  });

  it('loads the crowd samples only after unlock; cheer then uses the sample', async () => {
    const { engine, ctx, fetchBytes } = setup();
    expect(fetchBytes).not.toHaveBeenCalled();
    engine.unlock();
    await flush();
    await flush();
    expect(fetchBytes).toHaveBeenCalledTimes(SAMPLE_IDS.length);
    expect(engine.loadedSamples.sort()).toEqual([...SAMPLE_IDS].sort());
    const before = ctx.created.bufferSource ?? 0;
    engine.cue('cheer');
    expect(ctx.created.bufferSource).toBe(before + 1);
  });

  it('a missing sample falls back to the synthetic crowd swell', async () => {
    const ctx = new FakeAudioContext();
    const engine = new AudioEngine({
      createContext: () => ctx as unknown as AudioContext,
      storage: null,
      timers: fakeTimers(),
      fetchBytes: () => Promise.reject(new Error('404')),
    });
    engine.unlock();
    await flush();
    await flush();
    expect(engine.loadedSamples).toEqual([]);
    engine.cue('groan');
    expect(engine.activeVoices).toBe(1);
  });

  it('music: starts once running, follows the track, stops when music is muted', async () => {
    const { engine, timers } = setup();
    engine.music('menu', false);
    expect(timers.active).toBe(0); // locked: nothing scheduled yet
    engine.unlock();
    await flush();
    expect(timers.active).toBe(1);
    timers.run();
    engine.music('match', true);
    expect(engine.musicState).toEqual({ track: 'match', intense: true });
    expect(timers.active).toBe(0); // no loop during play
    engine.music('menu', false);
    engine.setSettings({ musicMuted: true });
    expect(timers.active).toBe(0);
    engine.setSettings({ musicMuted: false });
    expect(timers.active).toBe(1);
    engine.visibility(true); // hidden tab: throttled timers would stutter, so the music waits
    expect(timers.active).toBe(0);
    engine.visibility(false);
    expect(timers.active).toBe(1);
    engine.destroy();
    expect(timers.active).toBe(0);
    expect(engine.status).toBe('off');
  });
});
