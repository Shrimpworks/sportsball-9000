// A menu sequencer and short match phrases. The original full match loop remains
// available only through the developer audio panel.
import type { Motif } from './director';
import { Kit } from './synth';

export type Track = 'menu' | 'match';
/** 'retro': the same patterns played by a tinny General-MIDI-like band (audition only, ?audio=debug). */
export type MusicStyle = 'default' | 'retro';

type Song = {
  bpm: number;
  /** Chord tones (MIDI) per bar. */
  chords: number[][];
  /** Bass root offset per bar from `bassRoot`. */
  bassShift: number[];
  bass: number[];
  /** Lead MIDI per step per bar (0 = rest). */
  lead: number[][];
  kick: string;
  snare: string;
  hat: string;
  stab: string;
};

export const SONGS: Readonly<Record<Track, Song>> = {
  menu: {
    bpm: 120,
    chords: [
      [50, 53, 57],
      [46, 50, 53],
      [48, 52, 55],
      [45, 49, 52],
    ],
    bassShift: [0, -4, -2, -5],
    bass: [38, 0, 0, 38, 0, 0, 38, 0, 38, 0, 0, 38, 0, 0, 45, 0],
    lead: [
      [62, 0, 0, 65, 0, 0, 69, 0, 0, 0, 67, 0, 65, 0, 0, 0],
      [65, 0, 0, 62, 0, 0, 58, 0, 0, 0, 60, 0, 62, 0, 0, 0],
      [64, 0, 0, 67, 0, 0, 72, 0, 0, 0, 71, 0, 67, 0, 0, 0],
      [69, 0, 0, 0, 0, 0, 0, 0, 67, 0, 64, 0, 61, 0, 0, 0],
    ],
    kick: 'x.......x.......',
    snare: '....x.......x...',
    hat: '..x...x...x...x.',
    stab: 'x.....x...x.....',
  },
  match: {
    bpm: 150,
    chords: [
      [50, 53, 57],
      [46, 50, 53],
      [48, 52, 55],
      [45, 49, 52],
    ],
    bassShift: [0, -4, -2, -5],
    bass: [38, 38, 50, 38, 0, 38, 50, 38, 38, 38, 50, 38, 0, 38, 48, 50],
    lead: [
      [74, 0, 72, 74, 0, 77, 0, 74, 0, 72, 0, 69, 0, 0, 0, 0],
      [70, 0, 69, 70, 0, 74, 0, 70, 0, 69, 0, 65, 0, 0, 0, 0],
      [72, 0, 71, 72, 0, 76, 0, 72, 0, 71, 0, 67, 0, 0, 0, 0],
      [73, 0, 0, 76, 0, 0, 79, 0, 0, 0, 76, 0, 73, 0, 69, 0],
    ],
    kick: 'x...x...x...x...',
    snare: '....x.......x..x',
    hat: 'x.x.x.x.x.x.x.x.',
    stab: 'x..x..x...x..x..',
  },
};

// D minor chip phrases, in the gaps between the whistle, horn attack and countdown ticks.
const MOTIFS = {
  kickoff: { delay: 0.40, spacing: 0.115, notes: [69, 74, 77] },
  goal: { delay: 0.23, spacing: 0.115, notes: [74, 77, 84, 86] },
  countdown: { delay: 0.15, spacing: 0.14, notes: [76, 73, 69] },
} satisfies Record<Motif, { delay: number; spacing: number; notes: number[] }>;

const midi = (n: number): number => 440 * Math.pow(2, (n - 69) / 12);

export type Timers = {
  setInterval(fn: () => void, ms: number): number;
  clearInterval(id: number): void;
};

/** Seconds scheduled ahead of the audio clock; the timer runs every TICK_MS. */
const AHEAD_S = 0.12;
const TICK_MS = 25;
const FADE_S = 0.35;
/** Starting from silence (unlock, unmute): a quick linear fade and the downbeat right away, so music is heard at once. */
const COLD_FADE_S = 0.04;

export class MusicPlayer {
  private track: Track | null = null;
  private intense = false;
  private gain: GainNode | null = null;
  private kit: Kit | null = null;
  private timer: number | null = null;
  private step = 0;
  private next = 0;

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly dest: AudioNode,
    private readonly timers: Timers,
    /** Called with the audio-clock time of the first note after a cold start. */
    private readonly onFirstNote?: (at: number) => void,
  ) {}
  private pendingFirst = false;
  private style: MusicStyle = 'default';

  private previewLoop = false;
  private phrase: GainNode | null = null;

  motif(id: Motif | null): void {
    const now = this.ctx.currentTime;
    const old = this.phrase;
    if (old) {
      old.gain.setValueAtTime(1, now);
      old.gain.linearRampToValueAtTime(0, now + 0.012);
      this.phrase = null;
    }
    if (!id || this.previewLoop || this.track !== 'match') return;

    const bus = this.ctx.createGain();
    bus.connect(this.dest);
    this.phrase = bus;
    const { delay, spacing, notes } = MOTIFS[id];
    notes.forEach((note, i) => {
      const t = now + delay + i * spacing;
      const end = t + (i === notes.length - 1 ? 0.21 : spacing);
      const voice = this.ctx.createGain();
      voice.connect(bus);
      voice.gain.setValueAtTime(0, t);
      voice.gain.linearRampToValueAtTime(id === 'goal' ? 0.42 : 0.26, t + 0.012);
      voice.gain.linearRampToValueAtTime(0, end);
      const osc = this.ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = midi(note);
      osc.connect(voice);
      osc.start(t);
      osc.stop(end);
      if (i === notes.length - 1) osc.addEventListener('ended', () => {
        bus.disconnect();
        if (this.phrase === bus) this.phrase = null;
      });
    });
  }

  /** Switch instrument style; a playing loop restarts in the new style. */
  setStyle(style: MusicStyle): void {
    if (style === this.style) return;
    this.style = style;
    const { track, intense } = this.current;
    if (track) {
      const preview = this.previewLoop;
      this.set(null, false);
      this.set(track, intense, preview);
    }
  }

  get current(): { track: Track | null; intense: boolean } {
    return { track: this.track, intense: this.intense };
  }

  /** Switch track (crossfade) or intensity; null stops. Cheap to call every frame. */
  set(track: Track | null, intense: boolean, previewLoop = false): void {
    this.intense = intense && track === 'match';
    const preview = track === 'match' && previewLoop;
    if (track === this.track && preview === this.previewLoop) return;
    this.previewLoop = preview;
    const cold = this.track === null;
    this.fadeOut();
    this.track = track;
    if (!track || (track === 'match' && !preview)) return;
    const g = this.ctx.createGain();
    const t = this.ctx.currentTime;
    if (cold) {
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(1, t + COLD_FADE_S);
    } else {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(1, t + FADE_S);
    }
    this.pendingFirst = cold;
    g.connect(this.dest);
    this.gain = g;
    this.kit = new Kit(this.ctx, g, 0.5);
    this.step = 0;
    this.next = t + (cold ? 0.01 : 0.06);
    this.timer = this.timers.setInterval(() => this.pump(), TICK_MS);
    this.pump(); // schedule the first notes now, not one timer tick later
  }

  /** Re-anchor after the tab was hidden (timers were throttled): skip missed steps instead of bursting. */
  resync(): void {
    if (this.track) this.next = Math.max(this.next, this.ctx.currentTime + 0.05);
  }

  stop(): void {
    this.set(null, false);
  }

  private fadeOut(): void {
    this.motif(null);
    if (this.timer !== null) this.timers.clearInterval(this.timer);
    this.timer = null;
    const g = this.gain;
    if (g) {
      const t = this.ctx.currentTime;
      g.gain.cancelScheduledValues(t);
      g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + FADE_S);
      globalThis.setTimeout(() => g.disconnect(), (FADE_S + 0.3) * 1000);
    }
    this.gain = null;
    this.kit = null;
  }

  private pump(): void {
    if (!this.track || !this.kit) return;
    const song = SONGS[this.track];
    const now = this.ctx.currentTime;
    if (this.next < now - 0.25) this.next = now + 0.02; // fell far behind (throttled): skip ahead
    while (this.next < now + AHEAD_S) {
      const spb = 60 / (song.bpm * (this.intense ? 1.05 : 1)) / 4;
      this.schedule(song, this.step, this.next, spb);
      if (this.pendingFirst) {
        this.pendingFirst = false;
        this.onFirstNote?.(this.next);
      }
      this.next += spb;
      this.step = (this.step + 1) % 64;
    }
  }

  private schedule(s: Song, step: number, t: number, spb: number): void {
    const k = this.kit!;
    const bar = Math.floor(step / 16) % 4;
    const i = step % 16;
    if (this.style === 'retro') return this.scheduleRetro(s, bar, i, t, spb);
    const hot = this.intense;
    if (s.kick[i] === 'x') {
      k.tone('sine', 150, 42, t, 0.14, 0.85);
      k.burst('bandpass', 2800, 1.2, t, 0.008, 0.18); // beater click: the downbeat is audible on laptop speakers too
    }
    if (s.snare[i] === 'x') {
      k.burst('bandpass', 1900, 0.8, t, 0.12, 0.6);
      k.tone('triangle', 220, 160, t, 0.06, 0.3);
    }
    if (hot || s.hat[i] === 'x') k.burst('highpass', 7000, 0.7, t, hot ? 0.025 : 0.035, hot ? 0.24 : 0.3);
    const b = s.bass[i];
    if (b) {
      const f = midi(b + s.bassShift[bar]!);
      k.tone('square', f, f, t, spb * 0.9, 0.4);
    }
    if (s.stab[i] === 'x') for (const n of s.chords[bar]!) k.brass(midi(n + 12), t, spb * (hot ? 1.6 : 1.2), hot ? 0.2 : 0.15);
    const ln = s.lead[bar]![i];
    if (ln) {
      k.tone('square', midi(ln), midi(ln), t, spb * 1.6, 0.2, k.dest, 0.005);
      if (hot) k.tone('sawtooth', midi(ln + 12), midi(ln + 12), t, spb * 1.2, 0.08, k.dest, 0.005);
    }
  }

  /** Tinny MIDI band: woodblock and soft kick, plucked triangle bass, square/triangle lead, music-box chords. */
  private scheduleRetro(s: Song, bar: number, i: number, t: number, spb: number): void {
    const k = this.kit!;
    const hot = this.intense;
    if (s.kick[i] === 'x') k.tone('triangle', 110, 55, t, 0.08, 0.5);
    if (s.snare[i] === 'x') k.burst('bandpass', 1150, 7, t, 0.03, 0.8);
    if (hot || s.hat[i] === 'x') k.burst('bandpass', 2600, 8, t, 0.012, hot ? 0.3 : 0.36);
    const b = s.bass[i];
    if (b) {
      const f = midi(b + s.bassShift[bar]!);
      k.tone('triangle', f, f, t, spb * 0.6, 0.55);
    }
    if (s.stab[i] === 'x') for (const n of s.chords[bar]!) k.tone('triangle', midi(n + 24), midi(n + 24), t, spb * 1.4, hot ? 0.16 : 0.12);
    const ln = s.lead[bar]![i];
    if (ln) {
      k.tone('square', midi(ln), midi(ln), t, spb * 1.2, 0.16, k.dest, 0.004);
      k.tone('triangle', midi(ln + 12), midi(ln + 12), t, spb * 0.9, 0.1, k.dest, 0.004);
    }
  }
}
