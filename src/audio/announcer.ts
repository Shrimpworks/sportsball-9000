import { Kit } from './synth';
import type { Reaction } from './reactions';

// Offset and length in ms from impact, three pitch landmarks in Hz and a vowel colour.
type Burst = [offset: number, length: number, from: number, bend: number, end: number, colour: number];
type Lines = Record<Reaction, [Burst[], Burst[], ...Burst[][]]>;
const stage: Lines = {
  // A measured descent, a short-long pair and a syncopated four-note answer.
  halfway: [
    [[35, 86, 216, 282, 249, 0], [151, 88, 244, 320, 293, 2], [284, 193, 324, 301, 182, 1]],
    [[35, 117, 192, 278, 232, 3], [209, 252, 292, 346, 163, 1]],
    [[35, 71, 267, 328, 296, 2], [122, 60, 295, 246, 223, 0],
      [246, 78, 252, 315, 275, 1], [343, 123, 238, 192, 146, 3]],
  ],
  // Accelerating pickups, an upward scoop and a bouncing double accent.
  counter: [
    [[45, 84, 160, 213, 192, 3], [146, 63, 211, 270, 245, 0],
      [221, 51, 262, 327, 293, 2], [285, 135, 297, 405, 371, 1]],
    [[45, 66, 175, 218, 153, 0], [123, 128, 174, 295, 269, 1], [291, 143, 245, 363, 419, 2]],
    [[45, 102, 196, 313, 268, 2], [190, 56, 222, 247, 205, 3],
      [259, 58, 252, 308, 280, 0], [333, 99, 326, 429, 345, 1]],
  ],
  // Leave the hit clear. Vary the attack, rounded vowel, tail and breath together.
  tackle: [
    [[150, 183, 175, 136, 82, 3], [331, 63, 90, 77, 65, 0]],
    [[150, 238, 148, 183, 70, 3]],
    [[150, 64, 186, 205, 153, 1], [235, 142, 144, 103, 76, 3]],
    [[150, 99, 196, 125, 101, 3], [274, 113, 131, 157, 81, 0]],
  ],
  miss: [
    [[140, 58, 149, 207, 184, 0], [208, 68, 195, 264, 249, 1], [285, 86, 238, 329, 301, 2],
      [389, 399, 315, 438, 124, 1]],
    [[140, 81, 208, 270, 189, 2], [234, 71, 239, 321, 280, 0],
      [324, 434, 277, 390, 141, 1]],
  ],
  block: [
    [[140, 64, 182, 219, 153, 2], [216, 61, 161, 251, 211, 0],
      [289, 248, 202, 335, 240, 1], [588, 113, 204, 168, 105, 3]],
    [[140, 55, 148, 169, 132, 0], [205, 62, 183, 240, 181, 2], [280, 68, 209, 268, 236, 1],
      [362, 221, 255, 363, 217, 1], [610, 96, 191, 135, 112, 3]],
  ],
};
// Breath offset (ms), filter center (Hz) and duration (ms) for each tackle.
const breaths = [[313, 1300, 84], [348, 960, 90], [300, 1520, 102], [327, 1110, 76]] as const;
// Matched over the half-second following each trigger, including the lead-in.
const levels = {
  miss: [0.121, 0.121], block: [0.137, 0.137],
  halfway: [0.127, 0.108, 0.147], counter: [0.135, 0.138, 0.144],
  tackle: [0.17, 0.132, 0.195, 0.19],
};
const bands = [[450, 1680], [780, 1220], [470, 2140], [345, 870]] as const;

type Rotation = { seed: number; opener: number; last: number };

/** Independent cycles live on the page audio core. Only scheduled calls advance them. */
export class TakeCycle {
  private readonly history = new Map<Reaction, Rotation>();

  next(kind: Reaction, seed: number): number {
    const count = stage[kind].length;
    const prior = this.history.get(kind);
    if (prior?.seed === seed) {
      prior.last = (prior.last + 1) % count;
      return prior.last;
    }
    // Keep the simulation RNG untouched. With two takes, avoiding a consecutive
    // repeat can require the same opener after an even number of calls.
    let opener = (seed >>> 0) % count;
    while (prior && (opener === prior.last || (count > 2 && opener === prior.opener))) {
      opener = (opener + 1) % count;
    }
    this.history.set(kind, { seed, opener, last: opener });
    return opener;
  }
}

export function announce(ctx: BaseAudioContext, out: AudioNode, kind: Reaction, take: number) {
  const bus = ctx.createGain();
  bus.connect(out);
  const line = stage[kind][take]!;
  const start = ctx.currentTime;
  for (const [offset, length, from, bend, to, colour] of line) {
    const t = start + offset / 1000;
    const d = length / 1000;
    const end = t + d;
    const held = length > 200;
    const peak = levels[kind][take]! * (held ? 1 : 0.82);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(peak, t + 0.009);
    env.gain.linearRampToValueAtTime(peak * 0.82, end - (held ? 0.06 : 0.018));
    env.gain.linearRampToValueAtTime(0, end);
    env.connect(bus);

    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(from, t);
    osc.frequency.exponentialRampToValueAtTime(bend, t + d * (held ? 0.32 : 0.45));
    if (held) {
      // Hold the crest with a little pitch tremor before the dive.
      osc.frequency.exponentialRampToValueAtTime(bend * 0.94, t + d * 0.5);
      osc.frequency.exponentialRampToValueAtTime(bend * 0.99, t + d * 0.65);
    }
    osc.frequency.exponentialRampToValueAtTime(to, end);
    for (const band of [0, 1] as const) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.Q.value = band ? 5 : 2.5;
      const initial = bands[colour]![band];
      filter.frequency.setValueAtTime(initial, t);
      const target = kind === 'tackle' ? (band ? 760 : 280) : bands[(colour + 2) % 4]![band];
      filter.frequency.exponentialRampToValueAtTime(target, end);
      osc.connect(filter).connect(env);
    }
    osc.start(t);
    osc.stop(end);
  }
  if (kind === 'tackle') {
    const [offset, frequency, duration] = breaths[take]!;
    new Kit(ctx, bus, 0.5).burst('bandpass', frequency, 0.9, start + offset / 1000, duration / 1000, 0.09, bus, 0.012);
  }
  const [offset, length] = line[0]!;
  return { bus, openerEnd: start + (offset + length) / 1000 };
}
