// Web Audio engine: one AudioContext created on the first user gesture (autoplay policy), music and sfx buses into a
// compressor and a limiter, a voice cap, the crowd samples (lazy-loaded after unlock) and the player's settings.
// It implements the director's AudioOut port. Presentation only.

import type { AudioOut, CueId, CueOptions, MusicTrack } from './director';
import { MusicPlayer, type MusicStyle, type Timers } from './music';
import { DEFAULT_VARIANTS, Kit, RECIPES, VARIANT_IDS, VARIANTS, type Variant, type VariantCue } from './synth';
import {
  busGains,
  DEFAULT_AUDIO_SETTINGS,
  loadSettings,
  normalizeSettings,
  saveSettings,
  type AudioSettings,
  type SettingsStorage,
} from './settings';

import { SAMPLE_IDS, type SampleId } from './core';

/** Crowd recordings (see credits.json). Everything else is procedural. */
export { SAMPLE_IDS, type SampleId };

/** Loudness match for the samples (measured RMS: cheer -18 dBFS, groan -40, ambience -34). */
const SAMPLE_GAIN: Readonly<Record<SampleId, number>> = { 'crowd-cheer': 0.55, 'crowd-groan': 2.6, 'crowd-ambience': 1.3 };
/** Cue -> sample. */
const SAMPLE_CUES: Partial<Record<CueId, SampleId>> = { cheer: 'crowd-cheer', groan: 'crowd-groan' };
/** Seconds trimmed from each end of a decoded sample (MP3 decoder padding and the frame-cut lead-in). */
const EDGE_S = 0.06;

export const MAX_VOICES = 12;
/** Per-cue concurrent voices; the oldest voice of that cue is stolen beyond this. */
export const CUE_CAPS: Readonly<Partial<Record<CueId, number>>> = {
  cheer: 1,
  groan: 1,
  goalHorn: 1,
  whistleKickoff: 1,
  whistleFullTime: 1,
  tick10: 1,
  staminaLow: 1,
  win: 1,
  lose: 1,
  draw: 1,
};
const DEFAULT_CAP = 2;
/** The same cue retriggered within this many seconds is dropped (machine-gun guard). */
export const MIN_RETRIGGER_S = 0.04;
/** Longer guard for the cues that come in quick bursts (one-touch passing). */
export const RETRIGGER_S: Readonly<Partial<Record<CueId, number>>> = { pass: 0.07, receive: 0.07 };

/**
 * Per-cue level trims (linear). Pass sits 3 dB under its recipe so fast passing does not dominate; shots and
 * clearances also come down 3 dB (they peaked above 0 dBFS into the limiter). Measured loudness after the trims
 * (offline render, RMS of the loud part): shot -9.7, check -12.6, wall (hard) -12.3, pass -15.5, receive -19.1 dBFS.
 */
export const CUE_GAIN: Readonly<Partial<Record<CueId, number>>> = { pass: 0.708, shot: 0.708, clearance: 0.708 };

/**
 * Rapid-repeat ducking: each earlier play of the same cue within `window` seconds multiplies this one by `step`
 * (pass: 3 passes in 300 ms -> 0 dB, -3 dB, -6 dB). Keeps quick one-touch play from turning into a machine gun.
 */
export const REPEAT_DUCK: Readonly<Partial<Record<CueId, { window: number; step: number }>>> = {
  pass: { window: 0.3, step: 0.7 },
  receive: { window: 0.3, step: 0.7 },
  shot: { window: 0.3, step: 0.8 },
};

export type EngineStatus = 'off' | 'locked' | 'running';

/** Which A/B/C variant plays for wall hits and checks (picked on the ?audio=debug page, remembered). */
export const VARIANTS_KEY = 'sportsball9000.audio.variants.v1';
const isVariantCue = (id: CueId): id is VariantCue => id === 'bounce' || id === 'check';

/**
 * The page's audio core (src/audio/core.ts, main chunk): owns the context, the output chain and the music. The engine
 * plays effects into its buses and tells it which music to play. Never closed by the engine.
 */
export type CorePort = {
  context(): AudioContext | null;
  buses(): { sfx: GainNode; music: GainNode } | null;
  kick(reason: string): void;
  attachGame(): void;
  detachGame(): void;
  setMusic(track: MusicTrack, intense: boolean): void;
  setMusicStyle(style: MusicStyle): void;
  applySettings(s: AudioSettings): void;
  subscribe(fn: () => void): () => void;
};

export type EngineDeps = {
  /** The page's audio core (production). Tests may pass `createContext` instead to run the engine standalone. */
  core?: CorePort;
  /** Standalone mode (tests). Omit both to run silent (audio disabled): settings and UI still work. */
  createContext?: () => AudioContext;
  storage: SettingsStorage;
  /** Fetch a sample's bytes (lazy, after unlock). */
  fetchBytes?: (id: SampleId) => Promise<ArrayBuffer>;
  timers: Timers;
  /** Called with the audio-clock time of each scheduled sound (startup timing readout). */
  onSound?: (at: number) => void;
};

type Voice = { cue: CueId; end: number; gain: GainNode };

export class AudioEngine implements AudioOut {
  private ctx: AudioContext | null = null;
  private sfxBus: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private bedGain: GainNode | null = null;
  private bedSource: AudioBufferSourceNode | null = null;
  private musicPlayer: MusicPlayer | null = null;
  private samples = new Map<SampleId, AudioBuffer>();
  private loading = false;
  private voices: Voice[] = [];
  private lastPlayed = new Map<CueId, number>();
  /** Recent start times per ducked cue (audio clock). */
  private recent = new Map<CueId, number[]>();
  private vary = 0;
  private wantMusic: { track: MusicTrack; intense: boolean } = { track: null, intense: false };
  private bedLevel = 0;
  /** Tab hidden: timers are throttled to ~1/s there, so the sequencer would stutter; music waits for the tab. */
  private hidden = false;
  private listeners = new Set<(s: AudioSettings) => void>();
  private s: AudioSettings;
  private destroyed = false;
  private picked: Record<VariantCue, Variant> = { ...DEFAULT_VARIANTS };
  private unsubscribeCore: (() => void) | null = null;
  /** Something (the director, the debug panel) asked for a track; until then the core keeps its own menu loop. */
  private musicRequested = false;

  constructor(private readonly deps: EngineDeps) {
    this.s = loadSettings(deps.storage);
    try {
      const raw = JSON.parse(deps.storage?.getItem(VARIANTS_KEY) ?? 'null') as Partial<Record<VariantCue, string>> | null;
      for (const cue of ['bounce', 'check'] as const) {
        const v = raw?.[cue];
        if (v && (VARIANT_IDS as readonly string[]).includes(v)) this.picked[cue] = v as Variant;
      }
    } catch {
      // Defaults.
    }
  }

  /** Music instrument style (debug audition). */
  setMusicStyle(style: MusicStyle): void {
    this.musicStyle = style;
    if (this.deps.core) return this.deps.core.setMusicStyle(style);
    this.musicPlayer?.setStyle(style);
  }
  private musicStyle: MusicStyle = 'default';

  /** Play an arbitrary recipe as a voice (debug audition of the retro sounds); counts against the voice cap as `as`. */
  audition(recipe: (k: Kit, t: number) => number, as: CueId = 'click'): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || this.s.muted || !this.sfxBus) return;
    this.prune();
    if (this.voices.length >= MAX_VOICES) this.steal(this.voices[0]!);
    const g = ctx.createGain();
    g.connect(this.sfxBus);
    const at = ctx.currentTime;
    const dur = recipe(new Kit(ctx, g, (this.vary = (this.vary + 0.618034) % 1)), at);
    this.voices.push({ cue: as, end: at + dur, gain: g });
  }

  /** The variant that plays for a wall hit or a check. */
  variant(cue: VariantCue): Variant {
    return this.picked[cue];
  }

  /** Pick a variant (debug page); remembered in localStorage. */
  setVariant(cue: VariantCue, v: Variant): void {
    this.picked[cue] = v;
    try {
      this.deps.storage?.setItem(VARIANTS_KEY, JSON.stringify(this.picked));
    } catch {
      // Blocked storage: applies to this page only.
    }
  }

  get settings(): AudioSettings {
    return { ...this.s };
  }

  get status(): EngineStatus {
    if ((!this.deps.createContext && !this.deps.core) || this.destroyed) return 'off';
    return this.ctx && this.ctx.state === 'running' ? 'running' : 'locked';
  }

  /** Voices currently sounding (tests and the debug page). */
  get activeVoices(): number {
    this.prune();
    return this.voices.length;
  }

  get loadedSamples(): SampleId[] {
    return [...this.samples.keys()];
  }

  get musicState(): { track: MusicTrack; intense: boolean } {
    return { ...this.wantMusic };
  }

  /** Called on settings changes and on context state changes (read `status`). */
  subscribe(fn: (s: AudioSettings) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setSettings(patch: Partial<AudioSettings>): void {
    this.s = normalizeSettings({ ...this.s, ...patch });
    saveSettings(this.deps.storage, this.s);
    this.applyGains();
    this.applyMusic();
    for (const fn of this.listeners) fn(this.settings);
  }

  toggleMute(): void {
    this.setSettings({ muted: !this.s.muted });
  }

  resetSettings(): void {
    this.setSettings({ ...DEFAULT_AUDIO_SETTINGS });
  }

  /** Adopt the core's context (production) or create one (tests), and ask it to run. Safe to call any time. */
  unlock(): void {
    if (this.destroyed) return;
    const core = this.deps.core;
    if (core) {
      if (!this.ctx || this.ctx.state === 'closed') {
        const ctx = core.context();
        if (!ctx) return;
        this.adopt(ctx, core);
      }
      core.kick('engine');
      if (this.ctx?.state === 'running') this.onRunning();
      return;
    }
    if (!this.deps.createContext) return;
    if (!this.ctx) {
      try {
        this.ctx = this.deps.createContext();
      } catch {
        this.deps.createContext = undefined; // no Web Audio: stay silent
        return;
      }
      this.build(this.ctx);
      this.ctx.addEventListener?.('statechange', () => this.onRunning());
    }
    if (this.ctx.state !== 'running') void this.ctx.resume().then(() => this.onRunning(), () => {});
    else this.onRunning();
  }

  /** Tab visibility: resume an interrupted context (Safari) and re-anchor the music clock. */
  visibility(hidden: boolean): void {
    this.hidden = hidden;
    if (this.deps.core) return; // the core handles visibility (and keeps music off in a hidden tab)
    if (this.ctx && !hidden && this.ctx.state !== 'running') void this.ctx.resume().catch(() => {});
    this.applyMusic();
    if (!hidden) this.musicPlayer?.resync();
  }

  cue(id: CueId, options: CueOptions & { variant?: Variant } = {}): void {
    if (this.deps.core && this.ctx?.state === 'closed') this.unlock(); // the core recreated a closed context
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || this.s.muted || !this.sfxBus) return;
    const now = ctx.currentTime;
    let at = now + Math.max(0, options.delay ?? 0);
    const last = this.lastPlayed.get(id);
    if (last !== undefined && Math.abs(at - last) < (RETRIGGER_S[id] ?? MIN_RETRIGGER_S)) {
      if (!options.confirmed) return;
      // Two distinct impacts can arrive in one network batch. Separate their attacks by one tick.
      at = Math.max(at, last + 1 / 60);
    }
    this.prune();
    const cap = CUE_CAPS[id] ?? DEFAULT_CAP;
    const same = this.voices.filter((v) => v.cue === id);
    if (same.length >= cap) this.steal(same[0]!);
    if (this.voices.length >= MAX_VOICES) this.steal(this.voices[0]!);

    const g = ctx.createGain();
    g.gain.value = (options.gain ?? 1) * (CUE_GAIN[id] ?? 1) * this.duck(id, at);
    let out: AudioNode = g;
    if (options.pan && typeof ctx.createStereoPanner === 'function') {
      const p = ctx.createStereoPanner();
      p.pan.value = options.pan;
      g.connect(p);
      out = p;
    }
    out.connect(this.sfxBus);

    let dur = 0;
    const sample = SAMPLE_CUES[id];
    const buffer = sample ? this.samples.get(sample) : undefined;
    if (sample && buffer) dur = this.playSample(ctx, buffer, SAMPLE_GAIN[sample], g, at);
    else {
      const v = options.variant ?? (isVariantCue(id) ? this.picked[id] : undefined);
      const recipe = (isVariantCue(id) ? VARIANTS[id][v ?? DEFAULT_VARIANTS[id]].recipe : RECIPES[id]) ?? (sample ? FALLBACK_CROWD : undefined);
      if (!recipe) return;
      this.vary = (this.vary + 0.618034) % 1;
      const intensity = Math.max(0, Math.min(1, options.intensity ?? 1));
      dur = recipe(new Kit(ctx, g, this.vary, intensity), at);
    }
    this.lastPlayed.set(id, at);
    this.voices.push({ cue: id, end: at + dur, gain: g });
    this.deps.onSound?.(at);
  }

  music(track: MusicTrack, intense: boolean): void {
    this.wantMusic = { track, intense };
    this.musicRequested = true;
    this.applyMusic();
  }

  crowd(level: number): void {
    if (level === this.bedLevel) return;
    this.bedLevel = level;
    this.applyBed();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.listeners.clear();
    if (this.deps.core) {
      // The page keeps its context and music across session teardowns and dev hot reloads: never close it here.
      try {
        this.bedSource?.stop();
      } catch {
        // not started
      }
      this.bedGain?.disconnect();
      this.unsubscribeCore?.();
      this.deps.core.detachGame();
      this.ctx = null;
      return;
    }
    this.musicPlayer?.stop();
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }

  // ---- internals ----

  /** Production: play into the core's buses; the core owns music, gains and the output chain. */
  private adopt(ctx: AudioContext, core: CorePort): void {
    const buses = core.buses();
    if (!buses) return;
    this.ctx = ctx;
    this.sfxBus = buses.sfx;
    this.musicBus = buses.music;
    this.musicPlayer = null;
    this.bedSource = null;
    this.bedGain = ctx.createGain();
    this.bedGain.gain.value = 0;
    this.bedGain.connect(this.sfxBus);
    this.samples.clear();
    this.loading = false;
    ctx.addEventListener?.('statechange', () => this.onRunning());
    this.unsubscribeCore?.();
    this.unsubscribeCore = core.subscribe(() => {
      for (const fn of this.listeners) fn(this.settings);
    });
    core.attachGame();
    core.applySettings(this.s);
    core.setMusicStyle(this.musicStyle);
    // Keep the menu loop the core may already be playing; the director sets the scene's track on its next update.
    if (this.musicRequested) core.setMusic(this.wantMusic.track, this.wantMusic.intense);
  }

  private build(ctx: AudioContext): void {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 6;
    comp.ratio.value = 4;
    comp.attack.value = 0.003;
    comp.release.value = 0.15;
    // Brick-wall-ish limiter after the glue compressor: nothing clips at the output.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -2;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.08;
    this.sfxBus = ctx.createGain();
    this.musicBus = ctx.createGain();
    this.bedGain = ctx.createGain();
    this.bedGain.gain.value = 0;
    this.bedGain.connect(this.sfxBus);
    this.sfxBus.connect(comp);
    this.musicBus.connect(comp);
    comp.connect(limiter).connect(ctx.destination);
    this.musicPlayer = new MusicPlayer(ctx, this.musicBus, this.deps.timers, (at) => this.deps.onSound?.(at));
    this.musicPlayer.setStyle(this.musicStyle);
    this.applyGains();
  }

  private onRunning(): void {
    if (this.destroyed) return;
    for (const fn of this.listeners) fn(this.settings);
    if (!this.ctx || this.ctx.state !== 'running') return;
    this.applyMusic();
    this.applyBed();
    this.loadSamples();
  }

  private loadSamples(): void {
    if (this.loading || !this.deps.fetchBytes || !this.ctx) return;
    this.loading = true;
    const ctx = this.ctx;
    for (const id of SAMPLE_IDS) {
      this.deps
        .fetchBytes(id)
        .then((bytes) => ctx.decodeAudioData(bytes))
        .then((buf) => {
          this.samples.set(id, buf);
          if (id === 'crowd-ambience') this.applyBed();
          for (const fn of this.listeners) fn(this.settings);
        })
        .catch(() => {
          // Missing or undecodable: cheer/groan fall back to a synthetic swell, the bed stays silent.
        });
    }
  }

  private playSample(ctx: AudioContext, buffer: AudioBuffer, gain: number, out: AudioNode, at: number): number {
    const src = ctx.createBufferSource();
    const g = ctx.createGain();
    src.buffer = buffer;
    const len = Math.max(0.1, buffer.duration - 2 * EDGE_S);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(gain, at + 0.03);
    g.gain.setValueAtTime(gain, at + Math.max(0.05, len - 0.6));
    g.gain.exponentialRampToValueAtTime(0.0001, at + len);
    src.connect(g).connect(out);
    src.start(at, EDGE_S, len);
    return len;
  }

  private applyGains(): void {
    if (this.deps.core) return this.deps.core.applySettings(this.s);
    if (!this.ctx || !this.sfxBus || !this.musicBus) return;
    const { music, sfx } = busGains(this.s);
    const t = this.ctx.currentTime;
    this.sfxBus.gain.setTargetAtTime(sfx, t, 0.02);
    this.musicBus.gain.setTargetAtTime(music, t, 0.05);
  }

  private applyMusic(): void {
    if (this.deps.core) {
      if (this.musicRequested) this.deps.core.setMusic(this.wantMusic.track, this.wantMusic.intense);
      return;
    }
    const p = this.musicPlayer;
    if (!p || !this.ctx || this.ctx.state !== 'running') return;
    const silent = busGains(this.s).music === 0 || this.hidden;
    p.set(silent ? null : this.wantMusic.track, this.wantMusic.intense);
  }

  private applyBed(): void {
    const ctx = this.ctx;
    const buf = this.samples.get('crowd-ambience');
    if (!ctx || !this.bedGain || ctx.state !== 'running') return;
    if (buf && !this.bedSource && this.bedLevel > 0) {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      src.loopStart = EDGE_S;
      src.loopEnd = Math.max(EDGE_S + 0.5, buf.duration - EDGE_S);
      src.connect(this.bedGain);
      src.start(ctx.currentTime, EDGE_S);
      this.bedSource = src;
    }
    this.bedGain.gain.setTargetAtTime(this.bedLevel * SAMPLE_GAIN['crowd-ambience'] * 0.5, ctx.currentTime, 0.35);
  }

  /** Gain factor for a rapid repeat of `id` at `at`, and remember this play. */
  private duck(id: CueId, at: number): number {
    const rule = REPEAT_DUCK[id];
    if (!rule) return 1;
    const times = (this.recent.get(id) ?? []).filter((t) => at - t < rule.window && at >= t);
    times.push(at);
    this.recent.set(id, times);
    return Math.pow(rule.step, times.length - 1);
  }

  private prune(): void {
    const now = this.ctx?.currentTime ?? 0;
    this.voices = this.voices.filter((v) => v.end > now);
  }

  private steal(v: Voice): void {
    const ctx = this.ctx;
    this.voices = this.voices.filter((x) => x !== v);
    if (!ctx) return;
    v.gain.gain.cancelScheduledValues(ctx.currentTime);
    v.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.01);
    globalThis.setTimeout(() => v.gain.disconnect(), 120);
  }
}

/** Cheer/groan before (or without) the samples: a short filtered-noise crowd swell. */
const FALLBACK_CROWD = (k: Kit, t: number): number => {
  for (const [f, q, w] of [
    [420, 4, 0.5],
    [950, 5, 0.35],
    [2400, 6, 0.18],
  ] as const) {
    k.burst('bandpass', f * k.pick(0.95, 1.05), q, t, 1.4, w, k.dest, 0.35);
  }
  return 1.9;
};
