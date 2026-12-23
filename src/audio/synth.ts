// Procedural sound effects: our own Web Audio recipes (oscillators, a shared noise buffer, filters, envelopes and a
// soft-clip drive). No asset files, no attribution. Each recipe schedules nodes from time `t` into `dest` and
// returns how long it lasts, so the engine can cap and recycle voices.

import type { CueId } from './director';

type Ctx = BaseAudioContext;

const noiseBuffers = new WeakMap<Ctx, AudioBuffer>();
const driveCurves = new WeakMap<Ctx, Float32Array<ArrayBuffer>>();

function noiseBuffer(ctx: Ctx): AudioBuffer {
  let b = noiseBuffers.get(ctx);
  if (!b) {
    b = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 1.5), ctx.sampleRate);
    const d = b.getChannelData(0);
    // Fixed LCG: the same noise every page load (no Math.random in presentation either).
    let x = 0x2545f491;
    for (let i = 0; i < d.length; i++) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      d[i] = x / 0x80000000 - 1;
    }
    noiseBuffers.set(ctx, b);
  }
  return b;
}

function driveCurve(ctx: Ctx): Float32Array<ArrayBuffer> {
  let c = driveCurves.get(ctx);
  if (!c) {
    c = new Float32Array(1024);
    for (let i = 0; i < c.length; i++) c[i] = Math.tanh(3 * (i / 511.5 - 1));
    driveCurves.set(ctx, c);
  }
  return c;
}

/** Small helpers bound to one voice's output node. */
export class Kit {
  private shaper: WaveShaperNode | null = null;
  /** Variation in 0..1 for this voice (the engine passes a counter-based value). */
  constructor(
    readonly ctx: Ctx,
    readonly dest: AudioNode,
    readonly vary: number,
    /** 0..1 how hard (wall hits scale with ball speed); 1 by default. */
    readonly intensity = 1,
  ) {}

  /** Interpolate by intensity: soft value at 0, hard value at 1. */
  by(soft: number, hard: number): number {
    return soft + (hard - soft) * this.intensity;
  }

  /** A few short noise grains, `gap` seconds apart and fading: a panel or pad rattling after the hit. */
  rattle(t: number, grains: number, gap: number, freq: number, q: number, peak: number, out: AudioNode = this.dest): void {
    for (let i = 0; i < grains; i++) {
      const jitter = (((this.vary * 997 + i * 0.37) % 1) - 0.5) * gap * 0.5;
      this.burst('bandpass', freq * (1 + (i % 2) * 0.12), q, t + i * gap + jitter, 0.012, peak * Math.pow(0.55, i), out);
    }
  }

  /** A value between a and b picked by this voice's variation. */
  pick(a: number, b: number): number {
    return a + (b - a) * this.vary;
  }

  drive(): AudioNode {
    if (!this.shaper) {
      this.shaper = this.ctx.createWaveShaper();
      this.shaper.curve = driveCurve(this.ctx);
      this.shaper.connect(this.dest);
    }
    return this.shaper;
  }

  env(g: GainNode, t: number, attack: number, peak: number, decay: number): void {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  tone(type: OscillatorType, f0: number, f1: number, t: number, dur: number, peak: number, out: AudioNode = this.dest, attack = 0.002): void {
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(f1, 1), t + dur);
    this.env(g, t, attack, peak, dur);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + attack + dur + 0.05);
  }

  burst(type: BiquadFilterType, freq: number, q: number, t: number, dur: number, peak: number, out: AudioNode = this.dest, attack = 0.001): BiquadFilterNode {
    const n = this.ctx.createBufferSource();
    n.buffer = noiseBuffer(this.ctx);
    const f = this.ctx.createBiquadFilter();
    const g = this.ctx.createGain();
    f.type = type;
    f.frequency.setValueAtTime(freq, t);
    f.Q.value = q;
    this.env(g, t, attack, peak, dur);
    n.connect(f).connect(g).connect(out);
    n.start(t, this.vary);
    n.stop(t + attack + dur + 0.05);
    return f;
  }

  /** Detuned-saw "brass" note with a filter swell. */
  brass(f: number, t: number, dur: number, peak: number, out: AudioNode = this.dest): void {
    const lp = this.ctx.createBiquadFilter();
    const g = this.ctx.createGain();
    lp.type = 'lowpass';
    lp.Q.value = 1.4;
    lp.frequency.setValueAtTime(f * 1.5, t);
    lp.frequency.exponentialRampToValueAtTime(f * 6, t + 0.035);
    lp.frequency.exponentialRampToValueAtTime(f * 2.5, t + dur);
    for (const cents of [0, 8, -8]) {
      const o = this.ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = f;
      o.detune.value = cents;
      o.connect(lp);
      o.start(t);
      o.stop(t + dur + 0.1);
    }
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.012);
    g.gain.exponentialRampToValueAtTime(peak * 0.6, t + dur * 0.6);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.05);
    lp.connect(g).connect(out);
  }

  whistle(t: number, dur: number): void {
    const { ctx } = this;
    const g = ctx.createGain();
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 2900;
    bp.Q.value = 3;
    for (const f of [2780, 2905]) {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(f * 0.97, t);
      o.frequency.linearRampToValueAtTime(f, t + 0.04);
      o.connect(bp);
      o.start(t);
      o.stop(t + dur + 0.1);
    }
    // The pea's trill: fast tremolo on the gain.
    const am = ctx.createOscillator();
    const amg = ctx.createGain();
    am.frequency.value = this.pick(26, 32);
    amg.gain.value = 0.45;
    am.connect(amg).connect(g.gain);
    am.start(t);
    am.stop(t + dur + 0.1);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.5, t + 0.02);
    g.gain.setValueAtTime(0.5, t + Math.max(0.03, dur - 0.05));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    bp.connect(g).connect(this.dest);
    this.burst('bandpass', 3200, 1, t, dur, 0.05);
  }

  horn(t: number, dur: number): void {
    const { ctx } = this;
    const lp = ctx.createBiquadFilter();
    const g = ctx.createGain();
    const vib = ctx.createOscillator();
    const vg = ctx.createGain();
    lp.type = 'lowpass';
    lp.Q.value = 2;
    lp.frequency.setValueAtTime(400, t);
    lp.frequency.exponentialRampToValueAtTime(2200, t + 0.12);
    vib.frequency.value = 5.5;
    vg.gain.value = 3;
    vib.connect(vg);
    for (const f of [110, 164.8, 220, 277.2]) {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = f;
      vg.connect(o.frequency);
      o.connect(lp);
      o.start(t);
      o.stop(t + dur + 0.2);
    }
    vib.start(t);
    vib.stop(t + dur + 0.2);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.32, t + 0.05);
    g.gain.setValueAtTime(0.32, t + dur - 0.15);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.15);
    lp.connect(g).connect(this.drive());
  }
}

/** Procedural recipes. Returns the voice length in seconds. Crowd cues are samples (see samples.ts). */
export const RECIPES: Partial<Record<CueId, (k: Kit, t: number) => number>> = {
  pass(k, t) {
    k.tone('sine', k.pick(170, 200), 60, t, 0.09, 0.8);
    k.burst('bandpass', k.pick(1800, 2400), 1.2, t, 0.03, 0.35);
    return 0.15;
  },
  shot(k, t) {
    k.tone('sine', k.pick(150, 175), 45, t, 0.16, 1, k.drive());
    k.burst('bandpass', 2600, 0.9, t, 0.035, 0.6);
    const f = k.burst('highpass', 600, 0.7, t + 0.02, 0.28, 0.18);
    f.frequency.exponentialRampToValueAtTime(5000, t + 0.3);
    return 0.4;
  },
  clearance(k, t) {
    k.tone('sine', k.pick(130, 150), 40, t, 0.18, 0.9, k.drive());
    k.burst('bandpass', 1800, 0.9, t, 0.04, 0.5);
    const f = k.burst('highpass', 500, 0.7, t + 0.02, 0.35, 0.14);
    f.frequency.exponentialRampToValueAtTime(3500, t + 0.35);
    return 0.45;
  },
  receive(k, t) {
    k.tone('sine', 140, 90, t, 0.05, 0.4);
    k.burst('lowpass', 900, 0.8, t, 0.04, 0.22);
    return 0.1;
  },
  keeperCatch(k, t) {
    k.tone('sine', 120, 70, t, 0.07, 0.6);
    k.burst('bandpass', 1200, 1.4, t, 0.06, 0.6);
    k.burst('highpass', 3500, 0.7, t, 0.02, 0.15);
    return 0.15;
  },
  goalHorn(k, t) {
    k.horn(t, 1.3);
    return 1.5;
  },
  whistleKickoff(k, t) {
    k.whistle(t, 0.35);
    return 0.45;
  },
  whistleFullTime(k, t) {
    k.whistle(t, 0.22);
    k.whistle(t + 0.32, 0.22);
    k.whistle(t + 0.66, 0.9);
    return 1.65;
  },
  tick10(k, t) {
    k.tone('triangle', 1320, 1320, t, 0.06, 0.25);
    k.burst('highpass', 6000, 0.7, t, 0.01, 0.1);
    return 0.1;
  },
  staminaLow(k, t) {
    k.tone('triangle', 392, 392, t, 0.09, 0.18);
    k.tone('triangle', 294, 294, t + 0.11, 0.14, 0.18);
    return 0.3;
  },
  click(k, t) {
    k.tone('square', 1500, 1200, t, 0.025, 0.12);
    return 0.05;
  },
  ready(k, t) {
    k.tone('square', 523, 523, t, 0.07, 0.13);
    k.tone('square', 784, 784, t + 0.08, 0.14, 0.15);
    return 0.25;
  },
  countBeep(k, t) {
    k.tone('square', 880, 880, t, 0.12, 0.14);
    return 0.15;
  },
  countGo(k, t) {
    k.tone('square', 1760, 1760, t, 0.4, 0.15);
    return 0.45;
  },
  win(k, t) {
    [523, 659, 784, 1047].forEach((f, i) => k.brass(f, t + i * 0.12, i === 3 ? 0.6 : 0.11, 0.14));
    return 1.1;
  },
  lose(k, t) {
    [392, 370, 349, 262].forEach((f, i) => k.brass(f, t + i * 0.18, i === 3 ? 0.7 : 0.16, 0.12));
    return 1.4;
  },
  draw(k, t) {
    [523, 659, 587, 523].forEach((f, i) => k.brass(f, t + i * 0.14, i === 3 ? 0.5 : 0.12, 0.12));
    return 1;
  },
};

// ---- Variants the owner picks between on the ?audio=debug page ----

export const VARIANT_IDS = ['A', 'B', 'C'] as const;
export type Variant = (typeof VARIANT_IDS)[number];
export type VariantCue = 'bounce' | 'check';
type VariantDef = { name: string; description: string; recipe: (k: Kit, t: number) => number };

/**
 * Wall hits: a ball off indoor-soccer or hockey dasher boards. A dull low thud plus a short board/plastic rattle, no
 * ringing partials and nothing longer than ~0.2 s. Intensity (from the ball's speed) scales the level, the
 * brightness and the rattle. Check (body contact): noise only, so nothing pitched; a low shoulder thud with a
 * short crunch, distinct from the wall (no rattle) and from kicks (no tonal thump, no click).
 */
export const VARIANTS: Readonly<Record<VariantCue, Readonly<Record<Variant, VariantDef>>>> = {
  bounce: {
    A: {
      name: 'Board thud',
      description: 'Short low thud with a dull board slap and a light plastic rattle.',
      recipe(k, t) {
        k.tone('sine', k.by(95, 125), 55, t, k.by(0.05, 0.08), k.by(0.35, 0.8));
        k.burst('lowpass', k.by(700, 1500), 0.8, t, k.by(0.04, 0.06), k.by(0.3, 0.75));
        k.rattle(t + 0.012, k.intensity > 0.5 ? 3 : 2, 0.014, 1900, 2.5, k.by(0.05, 0.16));
        return 0.16;
      },
    },
    B: {
      name: 'Hockey boards',
      description: 'Deeper board flex (a hollow panel boom) and a longer panel rattle; the most "dasher boards".',
      recipe(k, t) {
        k.tone('sine', k.by(85, 110), 48, t, k.by(0.06, 0.09), k.by(0.35, 0.85));
        k.burst('bandpass', k.by(320, 420), 1.1, t, k.by(0.07, 0.11), k.by(0.35, 0.8));
        k.burst('lowpass', k.by(900, 1800), 0.7, t, 0.03, k.by(0.2, 0.55));
        k.rattle(t + 0.015, k.intensity > 0.6 ? 4 : k.intensity > 0.3 ? 3 : 2, 0.016, 2300, 2, k.by(0.06, 0.18));
        return 0.2;
      },
    },
    C: {
      name: 'Futsal wall',
      description: 'Tight and dry: a quick slap on a hard wall, almost no rattle.',
      recipe(k, t) {
        k.tone('sine', k.by(130, 160), 70, t, k.by(0.035, 0.05), k.by(0.3, 0.7));
        k.burst('lowpass', k.by(1500, 2600), 0.7, t, k.by(0.015, 0.025), k.by(0.35, 0.8));
        k.burst('bandpass', 650, 1, t, 0.04, k.by(0.15, 0.35));
        if (k.intensity > 0.6) k.rattle(t + 0.01, 1, 0.015, 2000, 2.5, 0.06);
        return 0.12;
      },
    },
  },
  check: {
    A: {
      name: 'Shoulder thud',
      description: 'Low shoulder-to-shoulder thud with a short crunch on top; quick decay.',
      recipe(k, t) {
        const body = k.burst('lowpass', 420, 1.2, t, 0.12, 1.1, k.drive());
        body.frequency.exponentialRampToValueAtTime(160, t + 0.12);
        k.burst('lowpass', 140, 0.9, t, 0.09, 0.9, k.drive());
        k.burst('bandpass', k.pick(1100, 1400), 1.6, t + 0.004, 0.035, 0.32);
        return 0.18;
      },
    },
    B: {
      name: 'Pads crunch',
      description: 'Shorter thud with more crunch: padding and gear crackling on contact.',
      recipe(k, t) {
        k.burst('lowpass', 520, 1, t, 0.08, 0.95, k.drive());
        k.burst('lowpass', 160, 0.8, t, 0.06, 0.7, k.drive());
        for (let i = 0; i < 4; i++) k.burst('highpass', 2200 + i * 300, 0.8, t + 0.003 + i * 0.008, 0.01, 0.22 * Math.pow(0.7, i));
        k.burst('bandpass', 900, 1.4, t, 0.03, 0.3);
        return 0.14;
      },
    },
    C: {
      name: 'Heavy body slam',
      description: 'Deepest and heaviest: a big low body impact with a grunt-like mid thump, little crunch.',
      recipe(k, t) {
        const body = k.burst('lowpass', 300, 1.4, t, 0.16, 1.2, k.drive());
        body.frequency.exponentialRampToValueAtTime(110, t + 0.16);
        k.burst('bandpass', 600, 1.8, t + 0.006, 0.06, 0.4, k.drive());
        k.burst('bandpass', 1300, 1.5, t + 0.004, 0.025, 0.18);
        return 0.22;
      },
    },
  },
};

/** Best guesses until the owner picks (see docs/audio.md). */
export const DEFAULT_VARIANTS: Readonly<Record<VariantCue, Variant>> = { bounce: 'B', check: 'A' };

// ---- Retro MMO style (audition only, ?audio=debug) ----
// Original recipes in the spirit of early-2000s browser MMOs and General MIDI: chunky square blips, woodblock clacks,
// soft thuds. Our own synthesis; nothing sampled or copied from any game.

export type RetroSound = { id: string; name: string; description: string; recipe: (k: Kit, t: number) => number };

export const RETRO_SOUNDS: readonly RetroSound[] = [
  {
    id: 'retro-pass',
    name: 'Pass: chunky blip',
    description: 'Two-step square blip, like an old MIDI interface click.',
    recipe(k, t) {
      k.tone('square', 660, 660, t, 0.035, 0.1);
      k.tone('square', 440, 440, t + 0.03, 0.04, 0.08);
      k.burst('highpass', 4000, 0.7, t, 0.008, 0.06);
      return 0.1;
    },
  },
  {
    id: 'retro-wall',
    name: 'Wall: wooden clack',
    description: 'A short woodblock knock off the boards.',
    recipe(k, t) {
      k.burst('bandpass', 1150, 7, t, 0.03, 0.9);
      k.burst('bandpass', 2300, 9, t + 0.002, 0.018, 0.4);
      k.tone('triangle', 420, 330, t, 0.03, 0.18);
      return 0.08;
    },
  },
  {
    id: 'retro-check',
    name: 'Check: soft thud',
    description: 'A muffled, cushioned thump; gentle rather than crunchy.',
    recipe(k, t) {
      k.burst('lowpass', 260, 0.9, t, 0.09, 0.9);
      k.tone('triangle', 95, 60, t, 0.07, 0.35);
      return 0.14;
    },
  },
];
