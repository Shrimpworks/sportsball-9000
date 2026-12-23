// Audio core: the page's ONE AudioContext, its output chain and the menu music, in the MAIN chunk (installed by
// main.ts before the ~1.5 MB session chunk is fetched). Presentation only; nothing here touches the game.
//
// Why it exists (owner playtest in real Chrome, 2026-11-30; docs/audio.md "Startup in real Chrome"):
// - Chrome lets a page start audio WITHOUT a new gesture when the player already interacted with the site in this tab
//   (reload, dev-server full reload). The old warm-up then suspended that context on purpose, so the menu music
//   waited for another click. Now: if the context runs, music starts; if it is suspended, a small hint says
//   "Click anywhere to enable sound" until the first gesture.
// - The old engine closed the shared context on teardown (every dev hot reload), leaving the page silent for good.
//   The core is a page singleton (kept on window across hot reloads) and recreates a closed context.
// - Music lived in the session chunk and only started when the engine attached. The core starts the procedural menu
//   loop itself the moment the context runs: no samples, prefetch, idle callback or session chunk involved.
// - "running" is not proof of sound: an analyser on the output must see real samples ("verified"). Until then every
//   gesture retries (resume, restart the music), and the hint stays up.
// - Every transition is one console.info line ("[audio] …"); diag() feeds the ?audio=debug panel and the DEV menu.

import { announce, TakeCycle } from './announcer';
import { TICKS_PER_SECOND } from '../game/config';
import type { Reaction } from './reactions';
import type { Motif } from './director';
import { MusicPlayer, type MusicStyle, type Track } from './music';
import { busGains, browserSettingsStorage, loadSettings, type AudioSettings } from './settings';
import { Kit } from './synth';

export type AudioMode = 'on' | 'off' | 'debug';

/** Crowd recordings in public/audio/ (see src/audio/credits.json). */
export const SAMPLE_IDS = ['crowd-cheer', 'crowd-groan', 'crowd-ambience'] as const;
export type SampleId = (typeof SAMPLE_IDS)[number];

/** Events that may carry user activation (Chrome counts keydown, mousedown, pointerdown, pointerup, touchend...). */
export const GESTURES = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchend', 'keydown', 'keyup', 'click'] as const;

export function audioModeFor(search: string, webdriver: boolean, dev: boolean): AudioMode {
  const p = new URLSearchParams(search).get('audio');
  if (p === 'off') return 'off';
  if (p === 'debug' && dev) return 'debug';
  if (p === 'on' || p === 'debug') return 'on';
  return webdriver ? 'off' : 'on';
}

/**
 * off       audio disabled (?audio=off, automation)
 * locked    context suspended, waiting for a gesture (the hint shows)
 * starting  resume() asked, not running yet
 * running   context running, output not verified yet
 * verified  real samples seen on the output: sound is coming out
 * muted     running, but the player muted everything (nothing to verify)
 * silent    running but nothing came out for SILENT_AFTER_MS although music should play (keeps retrying)
 */
export type CorePhase = 'off' | 'locked' | 'starting' | 'running' | 'verified' | 'muted' | 'silent';

export type CoreDiag = {
  mode: AudioMode;
  phase: CorePhase;
  contextState: string;
  contexts: number;
  /** ms since navigation start (performance.now), null until it happened. */
  createdAt: number | null;
  lastGesture: { type: string; at: number } | null;
  firstGestureAt: number | null;
  runningAt: number | null;
  firstOutputAt: number | null;
  resumeCalls: number;
  resumeRejections: number;
  lastError: string | null;
  music: { track: Track | null; intense: boolean; style: MusicStyle; controller: 'core' | 'game' };
  muted: boolean;
  musicMuted: boolean;
  outputLatencyMs: number | null;
  /** How the context started: 'autoplay' (no gesture needed) or the gesture type that started it. */
  startedBy: string | null;
};

export type CoreOptions = {
  mode?: AudioMode;
  /** console.info by default; tests pass a collector. */
  log?: (line: string) => void;
  /** Delay before the "Click anywhere to enable sound" hint appears while locked (no flash on fast unlocks). */
  hintDelayMs?: number;
};

const RETRY_MS = 150;
const MAX_RETRIES = 12;
const VERIFY_POLL_MS = 20;
const SILENT_AFTER_MS = 2500;
/** Peak below this counts as silence (-66 dBFS). */
const SILENCE = 0.0005;
const VOICE_FADE = 0.012;
const HINT_DELAY_MS = 700;

type Listener = () => void;

export class AudioCore {
  readonly mode: AudioMode;
  private ctx: AudioContext | null = null;
  private sfx: GainNode | null = null;
  private musicGain: GainNode | null = null;
  private testGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private player: MusicPlayer | null = null;
  private voice: GainNode | null = null;
  private halfwayOpenerEnd = 0;
  private interrupted?: { gain: AudioParam; fadeAt: number };
  private voiceAfter = 0;
  private voiceAfterTick?: number;
  private readonly takes = new TakeCycle();
  private previewLoop = false;
  private style: MusicStyle = 'default';
  private wantTrack: Track | null = 'menu';
  private wantIntense = false;
  private gameControlsMusic = false;
  private hiddenTab = false;
  private settings: AudioSettings;
  private phaseValue: CorePhase;
  private retries = 0;
  private retryTimer: number | null = null;
  private verifyTimer: number | null = null;
  private verifyStart = 0;
  private hint: HTMLElement | null = null;
  private hintTimer: number | null = null;
  /** The hint may show only after its delay (no flash when the browser allows audio a moment after load). */
  private hintArmed = false;
  private listeners = new Set<Listener>();
  private fetched = new Map<SampleId, Promise<ArrayBuffer>>();
  private readonly log: (line: string) => void;
  private readonly d: CoreDiag;
  private gesturesOn = false;
  private disposed = false;

  constructor(
    private readonly win: Window,
    opts: CoreOptions = {},
  ) {
    this.mode = opts.mode ?? audioModeFor(win.location.search, !!win.navigator.webdriver, typeof __DEV_MODE__ !== 'undefined' && __DEV_MODE__);
    this.log = opts.log ?? ((line) => console.info(line));
    this.settings = loadSettings(browserSettingsStorage(win));
    this.phaseValue = this.mode === 'off' ? 'off' : 'locked';
    this.d = {
      mode: this.mode,
      phase: this.phaseValue,
      contextState: 'none',
      contexts: 0,
      createdAt: null,
      lastGesture: null,
      firstGestureAt: null,
      runningAt: null,
      firstOutputAt: null,
      resumeCalls: 0,
      resumeRejections: 0,
      lastError: null,
      music: { track: null, intense: false, style: 'default', controller: 'core' },
      muted: this.settings.muted,
      musicMuted: this.settings.musicMuted,
      outputLatencyMs: null,
      startedBy: null,
    };
    if (this.mode === 'off') return;
    this.addGestures();
    win.document.addEventListener('visibilitychange', this.onVisibility);
    // Create the context now. If the browser allows audio without a gesture (the player already used this site in
    // this tab), it starts running and the menu music plays at once; otherwise it waits suspended for a gesture.
    this.ensure();
    this.kick('load');
    this.hintTimer = win.setTimeout(() => {
      this.hintTimer = null;
      this.hintArmed = true;
      this.updateHint();
    }, opts.hintDelayMs ?? HINT_DELAY_MS);
    // Prefetch the crowd samples (bytes only, no decode) once the page has loaded.
    const prefetch = (): void => {
      for (const id of SAMPLE_IDS) void this.bytes(id).catch(() => {});
    };
    if (win.document.readyState === 'complete') win.setTimeout(prefetch, 200);
    else win.addEventListener('load', () => win.setTimeout(prefetch, 200), { once: true });
  }

  // ---- public ----

  get phase(): CorePhase {
    return this.phaseValue;
  }

  /** The page's context (recreated if a previous one was closed). Null when audio is off or Web Audio is missing. */
  context(): AudioContext | null {
    return this.ensure();
  }

  /** Buses the game engine plays into (they exist once a context does). */
  buses(): { sfx: GainNode; music: GainNode } | null {
    this.ensure();
    return this.sfx && this.musicGain ? { sfx: this.sfx, music: this.musicGain } : null;
  }

  musicPlayer(): MusicPlayer | null {
    this.ensure();
    return this.player;
  }

  /** Called on gestures, by the engine, by "Test sound": make the context run and the output verified. */
  kick(reason: string): void {
    const ctx = this.ensure();
    if (!ctx) return;
    if (ctx.state === 'running') return this.onRunning(reason);
    this.setPhase('starting', reason === 'load' ? undefined : `resume() on ${reason}`);
    this.d.resumeCalls += 1;
    ctx.resume().then(
      () => this.onStateChange(),
      (e: unknown) => {
        this.d.resumeRejections += 1;
        this.error(`resume() rejected on ${reason}: ${e instanceof Error ? `${e.name} ${e.message}` : String(e)}`);
      },
    );
    if (reason === 'load') return; // a pre-gesture attempt; no retry storm
    if (this.retryTimer === null && this.retries < MAX_RETRIES) {
      this.retryTimer = this.win.setTimeout(() => {
        this.retryTimer = null;
        this.retries += 1;
        if (this.ctx?.state !== 'running') this.kick('retry');
      }, RETRY_MS);
    }
  }

  /** The game engine takes over the music (track per scene). Detach on teardown; the core keeps the context. */
  attachGame(): void {
    this.gameControlsMusic = true;
    this.d.music.controller = 'game';
  }

  detachGame(): void {
    this.gameControlsMusic = false;
    this.d.music.controller = 'core';
    this.setMusic('menu', false);
  }

  /** Desired music; the engine calls this (and the core itself before the engine exists). */
  setMusic(track: Track | null, intense: boolean): void {
    if (track !== 'match') this.stopReaction();
    this.wantTrack = track;
    this.wantIntense = intense;
    this.applyMusic();
  }

  motif(id: Motif | null, confirmedTick?: number): void {
    this.stopReaction();
    this.voiceAfterTick = id && confirmedTick !== undefined ? confirmedTick + TICKS_PER_SECOND : undefined;
    this.voiceAfter = id && this.ctx ? this.ctx.currentTime + 1 : 0;
    this.player?.motif(id);
  }

  get announcing(): boolean {
    return !this.hiddenTab && !this.settings.muted && this.settings.sfx > 0 && this.settings.master > 0;
  }

  stopReaction(reason?: 'shot'): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    // A goal, pause or mute must still be able to cut a deferred fade short,
    // even if a save or miss has already taken over the voice slot.
    if (this.interrupted && (!reason || now >= this.interrupted.fadeAt)) {
      const { gain, fadeAt } = this.interrupted;
      if (now < fadeAt) {
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(1, now);
        gain.linearRampToValueAtTime(0, now + VOICE_FADE);
      }
      this.interrupted = undefined;
    }
    const voice = this.voice;
    if (!voice) return;
    // Adjacent confirmed ticks can share an audio quantum. Let the first
    // halfway note sound once, then yield the remaining phrase to the shot.
    const t = reason === 'shot' ? Math.max(now, this.halfwayOpenerEnd - VOICE_FADE) : now;
    if (t > now) this.interrupted = { gain: voice.gain, fadeAt: t };
    voice.gain.setValueAtTime(1, t);
    voice.gain.linearRampToValueAtTime(0, t + VOICE_FADE);
    this.voice = null;
  }

  react(kind: Reaction, seed = 0, tick?: number): boolean {
    const ctx = this.ctx;
    if (!this.announcing || !ctx || ctx.state !== 'running' || !this.sfx || this.wantTrack !== 'match') return false;
    // Online, both peers must accept the same settled tick. A batched confirmation
    // may arrive early on the audio clock, so still reserve the full motif below.
    if (this.voiceAfterTick !== undefined && tick !== undefined) {
      if (tick < this.voiceAfterTick) return false;
    } else if (ctx.currentTime < this.voiceAfter) return false;
    this.stopReaction(kind === 'miss' || kind === 'block' ? 'shot' : undefined);
    const start = Math.max(ctx.currentTime, this.voiceAfter);
    const { bus, openerEnd } = announce(ctx, this.sfx, kind, this.takes.next(kind, seed), start);
    this.voice = bus;
    this.halfwayOpenerEnd = kind === 'halfway' ? openerEnd : 0;
    return true;
  }

  /** Only the existing developer panel can request the old match loop. */
  previewMatchLoop(on: boolean): void {
    this.previewLoop = on;
    this.applyMusic();
  }

  setMusicStyle(style: MusicStyle): void {
    this.style = style;
    this.d.music.style = style;
    this.player?.setStyle(style);
  }

  /** New player settings (the engine owns persistence and calls this). */
  applySettings(s: AudioSettings): void {
    this.settings = { ...s };
    if (!this.announcing) this.stopReaction();
    this.d.muted = s.muted;
    this.d.musicMuted = s.musicMuted;
    this.applyGains();
    this.applyMusic();
    if (this.phaseValue === 'muted' && !s.muted) this.verify();
    if ((this.phaseValue === 'running' || this.phaseValue === 'verified') && s.muted) this.setPhase('muted');
    this.updateHint();
    this.emit();
  }

  /** "Test sound": a short two-tone beep straight to the output (ignores the volume settings), then verify. */
  testSound(): void {
    const ctx = this.ensure();
    if (!ctx || !this.testGain) return;
    this.kick('test');
    const at = ctx.currentTime + 0.02;
    const k = new Kit(ctx, this.testGain, 0.5);
    k.tone('square', 660, 660, at, 0.12, 0.25);
    k.tone('square', 880, 880, at + 0.14, 0.18, 0.25);
    this.log('[audio] test sound');
    this.verify(true);
  }

  /** Prefetched sample bytes (a fresh copy each call; decodeAudioData detaches its input). */
  bytes(id: SampleId): Promise<ArrayBuffer> {
    let p = this.fetched.get(id);
    if (!p) {
      const url = new URL(`audio/${id}.mp3`, new URL('.', this.win.document.baseURI)).href;
      p = this.win.fetch(url).then((res) => {
        if (!res.ok) throw new Error(`audio ${id}: HTTP ${res.status}`);
        return res.arrayBuffer();
      });
      p.catch(() => this.fetched.delete(id));
      this.fetched.set(id, p);
    }
    return p.then((b) => b.slice(0));
  }

  diag(): CoreDiag {
    const ctx = this.ctx;
    const latency = ctx ? ((ctx as AudioContext & { outputLatency?: number }).outputLatency ?? ctx.baseLatency ?? null) : null;
    return {
      ...this.d,
      phase: this.phaseValue,
      contextState: ctx?.state ?? 'none',
      outputLatencyMs: latency === null || latency === undefined ? null : Math.round(latency * 1000),
      music: { ...this.d.music, track: this.player?.current.track ?? null, intense: this.player?.current.intense ?? false },
    };
  }

  /** One line for logs and the debug panel. */
  summary(): string {
    const g = this.diag();
    const rel = (t: number | null): string => (t === null || g.firstGestureAt === null ? '–' : `${Math.round(t - g.firstGestureAt)} ms`);
    return [
      `phase ${g.phase} (context ${g.contextState}${g.startedBy ? `, started by ${g.startedBy}` : ''})`,
      `first gesture ${g.firstGestureAt === null ? '–' : `${Math.round(g.firstGestureAt)} ms after load`}`,
      `running ${g.runningAt === null ? '–' : g.firstGestureAt === null || g.runningAt < g.firstGestureAt ? `${Math.round(g.runningAt)} ms after load (no gesture needed)` : `+${rel(g.runningAt)}`}`,
      `first sound ${g.firstOutputAt === null ? '–' : g.firstGestureAt === null || g.firstOutputAt < g.firstGestureAt ? `${Math.round(g.firstOutputAt)} ms after load` : `+${rel(g.firstOutputAt)}`}`,
      `music ${g.music.track ?? 'off'}${g.music.intense ? '+' : ''} (${g.music.controller})`,
      `resume ${g.resumeCalls}× (${g.resumeRejections} rejected)`,
      g.outputLatencyMs !== null ? `output latency ${g.outputLatencyMs} ms` : '',
      g.lastError ? `last error: ${g.lastError}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Tests and full teardown only (the page keeps one core for its whole life, across hot reloads). */
  dispose(): void {
    this.disposed = true;
    this.stopReaction();
    this.removeGestures();
    this.win.document.removeEventListener('visibilitychange', this.onVisibility);
    for (const t of [this.retryTimer, this.verifyTimer, this.hintTimer]) if (t !== null) this.win.clearTimeout(t);
    this.player?.stop();
    this.hint?.remove();
    void this.ctx?.close().catch(() => {});
  }

  // ---- internals ----

  private ensure(): AudioContext | null {
    if (this.mode === 'off' || this.disposed) return null;
    if (this.ctx && this.ctx.state !== 'closed') return this.ctx;
    const w = this.win as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
    const Ctor = w.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) {
      this.error('Web Audio is not available in this browser');
      return null;
    }
    if (this.ctx) this.log('[audio] previous context was closed; creating a new one');
    let ctx: AudioContext;
    try {
      ctx = new Ctor({ latencyHint: 'interactive' });
    } catch (e) {
      this.error(`AudioContext could not be created: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    this.ctx = ctx;
    // A replacement context has a new clock and graph. Only the match's
    // confirmed tick deadline survives the old context.
    this.voiceAfter = 0;
    this.voice = null;
    this.halfwayOpenerEnd = 0;
    this.interrupted = undefined;
    this.d.contexts += 1;
    this.d.createdAt = this.now();
    this.log(`[audio] context created (${ctx.state})`);
    ctx.addEventListener?.('statechange', () => this.onStateChange());
    this.build(ctx);
    return ctx;
  }

  private build(ctx: AudioContext): void {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 6;
    comp.ratio.value = 4;
    comp.attack.value = 0.003;
    comp.release.value = 0.15;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -2;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.08;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.sfx = ctx.createGain();
    this.musicGain = ctx.createGain();
    this.testGain = ctx.createGain();
    this.sfx.connect(comp);
    this.musicGain.connect(comp);
    comp.connect(limiter);
    this.testGain.connect(limiter);
    limiter.connect(this.analyser);
    this.analyser.connect(ctx.destination);
    this.player?.stop();
    this.player = new MusicPlayer(ctx, this.musicGain, {
      setInterval: (fn, ms) => this.win.setInterval(fn, ms),
      clearInterval: (id) => this.win.clearInterval(id),
    });
    this.player.setStyle(this.style);
    this.applyGains();
  }

  private onStateChange = (): void => {
    const ctx = this.ctx;
    if (!ctx || this.disposed) return;
    const s = ctx.state as string;
    if (s === this.d.contextState) return;
    this.d.contextState = s;
    if (s === 'running') return this.onRunning(this.d.lastGesture?.type ?? 'autoplay');
    // suspended or Safari's 'interrupted' after running (another app took the audio, the tab was backgrounded...).
    this.log(`[audio] context ${s}`);
    if (this.d.runningAt !== null) {
      this.setPhase('locked');
      this.addGestures();
      this.updateHint();
    }
  };

  private onRunning(reason: string): void {
    if (this.d.runningAt === null || this.phaseValue === 'locked' || this.phaseValue === 'starting') {
      this.d.runningAt ??= this.now();
      this.d.startedBy ??= this.d.firstGestureAt === null ? 'autoplay' : reason;
      this.d.contextState = 'running';
      this.setPhase('running', `running${this.d.firstGestureAt === null ? ' without a gesture (browser allowed autoplay)' : ''}`);
    }
    if (this.retryTimer !== null) this.win.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retries = 0;
    this.applyGains();
    this.applyMusic();
    this.verify();
  }

  /** Watch the output for real samples. */
  private verify(force = false): void {
    if (this.phaseValue === 'verified' && !force) return;
    if (!this.ctx || this.ctx.state !== 'running') return;
    if (this.settings.muted && !force) {
      this.setPhase('muted', 'running, but sound is muted (M or the Sound toggle)');
      this.updateHint();
      return;
    }
    if (this.verifyTimer !== null) return;
    this.verifyStart = this.now();
    const buf = new Float32Array(this.analyser?.fftSize ?? 512);
    const poll = (): void => {
      this.verifyTimer = null;
      if (!this.analyser || !this.ctx || this.ctx.state !== 'running' || this.disposed) return;
      this.analyser.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const x of buf) peak = Math.max(peak, Math.abs(x));
      if (peak > SILENCE) {
        this.d.firstOutputAt ??= this.now();
        if (this.phaseValue !== 'verified') this.setPhase('verified', `sound is coming out (peak ${(20 * Math.log10(peak)).toFixed(0)} dBFS)`);
        this.removeGestures();
        this.updateHint();
        return;
      }
      if (this.now() - this.verifyStart > SILENT_AFTER_MS) {
        if (this.phaseValue !== 'silent' && this.expectsSound()) {
          this.setPhase('silent', 'running but no sound came out; the next click or key press retries');
          this.addGestures();
          this.updateHint();
        }
        return;
      }
      this.verifyTimer = this.win.setTimeout(poll, VERIFY_POLL_MS);
    };
    poll();
  }

  private expectsSound(): boolean {
    // Match events leave intentional stretches of silence.
    return !this.settings.muted && !this.settings.musicMuted && this.wantTrack === 'menu' && !this.hiddenTab;
  }

  private applyGains(): void {
    if (!this.ctx || !this.sfx || !this.musicGain) return;
    const { music, sfx } = busGains(this.settings);
    const t = this.ctx.currentTime;
    this.sfx.gain.setTargetAtTime(sfx, t, 0.02);
    this.musicGain.gain.setTargetAtTime(music, t, 0.05);
  }

  private applyMusic(): void {
    const p = this.player;
    if (!p || !this.ctx || this.ctx.state !== 'running') return;
    const silent = busGains(this.settings).music === 0 || this.hiddenTab;
    p.set(silent ? null : this.wantTrack, this.wantIntense, this.previewLoop);
  }

  private onGesture = (e: Event): void => {
    const at = this.now();
    this.d.lastGesture = { type: e.type, at: Math.round(at) };
    if (this.d.firstGestureAt === null) {
      this.d.firstGestureAt = at;
      this.log(`[audio] first gesture: ${e.type}${(e as KeyboardEvent).key ? ` (${(e as KeyboardEvent).key})` : ''}`);
    }
    if (this.phaseValue === 'silent') {
      // Running but nothing came out: restart the music and look again.
      this.player?.set(null, false);
      this.applyMusic();
      if (this.verifyTimer !== null) this.win.clearTimeout(this.verifyTimer);
      this.verifyTimer = null;
      this.verify(true);
    }
    if (this.phaseValue !== 'verified' && this.phaseValue !== 'muted') this.kick(e.type);
  };

  private onVisibility = (): void => {
    this.hiddenTab = this.win.document.hidden;
    if (this.hiddenTab) this.stopReaction();
    if (!this.hiddenTab && this.ctx && this.ctx.state !== 'running' && this.d.runningAt !== null) this.kick('visible');
    this.applyMusic();
    if (!this.hiddenTab) this.player?.resync();
  };

  private addGestures(): void {
    if (this.gesturesOn) return;
    this.gesturesOn = true;
    for (const g of GESTURES) this.win.addEventListener(g, this.onGesture, { capture: true, passive: true });
  }

  private removeGestures(): void {
    if (!this.gesturesOn) return;
    this.gesturesOn = false;
    for (const g of GESTURES) this.win.removeEventListener(g, this.onGesture, true);
  }

  private updateHint(): void {
    const show =
      this.mode !== 'off' &&
      this.hintArmed &&
      !this.settings.muted &&
      (this.phaseValue === 'locked' || this.phaseValue === 'starting' || this.phaseValue === 'silent');
    if (show && !this.hint) this.hint = this.makeHint();
    if (this.hint) this.hint.hidden = !show;
  }

  private makeHint(): HTMLElement {
    const doc = this.win.document;
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'arena-sound-hint-pill';
    b.setAttribute('data-audio-hint', '');
    b.setAttribute('aria-live', 'polite');
    b.innerHTML =
      '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3z"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg><span>Click anywhere to enable sound</span>';
    b.addEventListener('click', () => this.kick('hint'));
    doc.body.append(b);
    return b;
  }

  private setPhase(p: CorePhase, message?: string): void {
    const changed = p !== this.phaseValue;
    this.phaseValue = p;
    this.d.phase = p;
    if (changed || message) this.log(`[audio] ${message ?? p}${this.timingSuffix()}`);
    this.updateHint(); // the hint is a pure function of phase and settings: entering 'running' hides it at once
    this.emit();
  }

  private timingSuffix(): string {
    const g = this.d.firstGestureAt;
    return g === null ? ` (${Math.round(this.now())} ms after load)` : ` (+${Math.round(this.now() - g)} ms after the first gesture)`;
  }

  private error(msg: string): void {
    this.d.lastError = msg;
    this.log(`[audio] ERROR ${msg}`);
    this.emit();
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private now(): number {
    return this.win.performance.now();
  }
}

const KEY = '__sportsball9000AudioCore';

/** The page's core (one per page; survives dev hot reloads because it lives on window). */
export function installAudioCore(win: Window, opts?: CoreOptions): AudioCore {
  const holder = win as unknown as Record<string, AudioCore | undefined>;
  return (holder[KEY] ??= new AudioCore(win, opts));
}

export function audioCore(win: Window = window): AudioCore | null {
  return (win as unknown as Record<string, AudioCore | undefined>)[KEY] ?? null;
}

/** Tests only. */
export function resetAudioCoreForTests(win: Window): void {
  const holder = win as unknown as Record<string, AudioCore | undefined>;
  holder[KEY]?.dispose();
  delete holder[KEY];
}
