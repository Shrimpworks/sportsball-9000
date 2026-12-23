import { describe, expect, it } from 'vitest';
import { CONTROL_LEGEND } from '../game/config';
import { CUE_IDS } from './director';
import { FakeAudioContext, fakeTimers } from './fake-audio';
import { audioModeFor, isMuteKey, MUTE_KEY } from './index';
import { MusicPlayer, SONGS } from './music';
import { DEFAULT_VARIANTS, Kit, RECIPES, RETRO_SOUNDS, VARIANT_IDS, VARIANTS } from './synth';

// Read sources through process.getBuiltinModule (the project has no @types/node; see styles.test.ts).
type Fs = { readFileSync(p: string, enc: 'utf8'): string; readdirSync(p: string, o: { recursive: true }): string[] };
const fs = (globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }).process.getBuiltinModule('node:fs');
const srcDir = new URL('..', import.meta.url).pathname;

describe('audio mode', () => {
  it('on by default, off under automation, URL overrides, debug only in dev', () => {
    expect(audioModeFor('', false, false)).toBe('on');
    expect(audioModeFor('', true, false)).toBe('off');
    expect(audioModeFor('?audio=on', true, false)).toBe('on');
    expect(audioModeFor('?audio=off', false, true)).toBe('off');
    expect(audioModeFor('?audio=debug', false, true)).toBe('debug');
    expect(audioModeFor('?audio=debug', true, false)).toBe('on');
  });
});

describe('M mutes', () => {
  const key = (over: Partial<KeyboardEvent> & { target?: unknown } = {}) =>
    ({ code: MUTE_KEY, repeat: false, ctrlKey: false, metaKey: false, altKey: false, target: { tagName: 'BODY' }, ...over }) as KeyboardEvent;

  it('M toggles; typing, repeats and shortcuts do not', () => {
    expect(isMuteKey(key())).toBe(true);
    expect(isMuteKey(key({ target: { tagName: 'INPUT' } as unknown as EventTarget }))).toBe(false);
    expect(isMuteKey(key({ target: { tagName: 'TEXTAREA' } as unknown as EventTarget }))).toBe(false);
    expect(isMuteKey(key({ repeat: true }))).toBe(false);
    expect(isMuteKey(key({ metaKey: true }))).toBe(false);
    expect(isMuteKey(key({ code: 'KeyN' }))).toBe(false);
  });

  it('M is not a game control (no clash with the controls legend)', () => {
    const keys = CONTROL_LEGEND.flatMap((e) => e.keys.map((k) => k.toUpperCase()));
    expect(keys).not.toContain('M');
    // The input map and the session's own keys (Esc, P, O, 1/2/4/8) do not use KeyM either.
    for (const file of ['input.ts', 'session.ts']) expect(fs.readFileSync(`${srcDir}${file}`, 'utf8')).not.toContain("'KeyM'");
  });
});

describe('sounds', () => {
  it('every cue has a procedural recipe, A/B/C variants, or a crowd sample with a fallback', () => {
    const samples = new Set(['cheer', 'groan']);
    for (const id of CUE_IDS) expect(RECIPES[id] !== undefined || id in VARIANTS || samples.has(id), id).toBe(true);
  });

  const variantRecipes = Object.entries(VARIANTS).flatMap(([cue, vs]) => VARIANT_IDS.map((v) => [`${cue}:${v}`, vs[v].recipe] as const));

  it('every recipe and variant schedules sound and reports a sane length', () => {
    for (const [id, recipe] of [...Object.entries(RECIPES), ...variantRecipes]) {
      const ctx = new FakeAudioContext();
      const dest = ctx.createGain() as unknown as AudioNode;
      const len = recipe!(new Kit(ctx as unknown as BaseAudioContext, dest, 0.3), 0);
      expect(len, id).toBeGreaterThan(0);
      expect(len, id).toBeLessThan(2);
      expect(ctx.sources, id).toBeGreaterThan(0);
    }
  });

  const run = (recipe: (k: Kit, t: number) => number, intensity = 1) => {
    const ctx = new FakeAudioContext();
    const len = recipe(new Kit(ctx as unknown as BaseAudioContext, ctx.createGain() as unknown as AudioNode, 0.3, intensity), 0);
    const oscillators = ctx.nodes.filter((n) => n.kind === 'oscillator') as unknown as { frequency: { history: number[] } }[];
    const gains = ctx.nodes.filter((n) => n.kind === 'gain') as unknown as { gain: { history: number[] } }[];
    return { len, ctx, oscillators, peak: Math.max(...gains.flatMap((g) => g.gain.history)) };
  };

  it('check variants are body contact: noise only (no pitched or laser-like oscillator), short', () => {
    for (const v of VARIANT_IDS) {
      const r = run(VARIANTS.check[v].recipe);
      expect(r.oscillators, `check ${v}`).toHaveLength(0);
      expect(r.len, `check ${v}`).toBeLessThanOrEqual(0.25);
    }
  });

  it('wall-hit variants: a low thud (no oscillator above 200 Hz, so no metallic ring), short, louder when harder', () => {
    for (const v of VARIANT_IDS) {
      const hard = run(VARIANTS.bounce[v].recipe, 1);
      const soft = run(VARIANTS.bounce[v].recipe, 0.15);
      expect(hard.len, `bounce ${v}`).toBeLessThanOrEqual(0.25);
      for (const o of hard.oscillators) expect(Math.max(...o.frequency.history), `bounce ${v}`).toBeLessThanOrEqual(200);
      expect(hard.peak, `bounce ${v}`).toBeGreaterThan(soft.peak);
    }
  });

  it('wall hits, checks and kicks are built differently (each reads at a glance)', () => {
    const kick = run(RECIPES.pass!);
    const check = run(VARIANTS.check[DEFAULT_VARIANTS.check].recipe);
    const wall = run(VARIANTS.bounce[DEFAULT_VARIANTS.bounce].recipe);
    expect(kick.oscillators.length).toBeGreaterThan(0); // tonal thump
    expect(check.oscillators).toHaveLength(0); // all noise
    const grains = (r: ReturnType<typeof run>) => r.ctx.started.filter((x) => x.kind === 'bufferSource').length;
    expect(grains(wall)).toBeGreaterThan(grains(check)); // the board rattle
    expect(DEFAULT_VARIANTS).toEqual({ bounce: 'B', check: 'A' });
  });

  it('retro MMO style sounds (audition only) are short original recipes', () => {
    expect(RETRO_SOUNDS.map((r) => r.id)).toEqual(['retro-pass', 'retro-wall', 'retro-check']);
    for (const r of RETRO_SOUNDS) {
      const x = run(r.recipe);
      expect(x.len, r.id).toBeLessThanOrEqual(0.15);
      expect(x.ctx.sources, r.id).toBeGreaterThan(0);
    }
  });

  it('music: the retro MIDI style plays the same loop with other instruments (no saw brass)', () => {
    const ctx = new FakeAudioContext();
    const timers = fakeTimers();
    const player = new MusicPlayer(ctx as unknown as BaseAudioContext, ctx.createGain() as unknown as AudioNode, timers);
    player.setStyle('retro');
    player.set('menu', false);
    ctx.currentTime += 1;
    timers.run();
    const oscs = ctx.nodes.filter((n) => n.kind === 'oscillator') as unknown as { type?: string }[];
    expect(oscs.length).toBeGreaterThan(0);
    expect(oscs.some((o) => o.type === 'sawtooth')).toBe(false);
    player.setStyle('default'); // restarts the playing loop in the default style
    expect(player.current.track).toBe('menu');
    player.stop();
  });

  it('music: the sequencer schedules notes ahead and stops cleanly', () => {
    const ctx = new FakeAudioContext();
    const timers = fakeTimers();
    const player = new MusicPlayer(ctx as unknown as BaseAudioContext, ctx.createGain() as unknown as AudioNode, timers);
    player.set('match', false, true); // developer loop preview
    expect(ctx.sources).toBeGreaterThan(0); // cold start: the downbeat is scheduled at once, not a timer tick later
    timers.run();
    const first = ctx.sources;
    expect(first).toBeGreaterThan(0);
    ctx.currentTime += 1;
    timers.run();
    expect(ctx.sources).toBeGreaterThan(first);
    player.set('match', true, true);
    expect(player.current).toEqual({ track: 'match', intense: true });
    player.stop();
    expect(timers.active).toBe(0);
    for (const song of Object.values(SONGS)) {
      expect(song.lead).toHaveLength(4);
      for (const p of [song.kick, song.snare, song.hat, song.stab]) expect(p).toHaveLength(16);
    }
    expect(SONGS.match.bpm).toBeGreaterThan(SONGS.menu.bpm);
  });
});

describe('presentation boundary', () => {
  const files = fs.readdirSync(srcDir, { recursive: true }).filter((f) => f.endsWith('.ts'));
  const imports = (f: string) => [...fs.readFileSync(`${srcDir}${f}`, 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]!);

  it('the simulation, AI and netcode never import audio', () => {
    const core = files.filter((f) => /^(game|net|sim)\//.test(f));
    expect(core).toContain('game/match.ts');
    expect(core.length).toBeGreaterThan(20);
    for (const f of core) {
      expect(imports(f).filter((i) => i.includes('audio')), f).toEqual([]);
    }
  });

  it('audio only reads simulation types, config and eventsBetween', () => {
    const allowed = new Set(['../game/types', '../game/config', '../game/match']);
    const audio = files.filter((f) => f.startsWith('audio/') && !f.endsWith('.test.ts'));
    expect(audio).toContain('audio/director.ts');
    for (const f of audio) {
      for (const i of imports(f).filter((i) => i.startsWith('../'))) expect(allowed.has(i), `${f} imports ${i}`).toBe(true);
      const text = fs.readFileSync(`${srcDir}${f}`, 'utf8');
      for (const line of text.split('\n').filter((line) => line.includes("'../game/match'"))) {
        expect(line.trim(), f).toBe("import { eventsBetween } from '../game/match';");
      }
    }
  });
});
