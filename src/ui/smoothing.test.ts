// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { PRESETS } from '../game/config';
import { fixtureMatch } from '../game/fixture';
import { buildCpuIntents } from '../game/ai';
import { aiHumans, createMatch, HITBOX, stepMatch } from '../game/match';
import type { Intent, MatchState, RenderFrame, Vec } from '../game/types';

// court.ts imports Phaser, which needs a canvas. Only the pure describeCourt model is used here.
vi.mock('phaser', () => ({ AUTO: 0, Game: class {}, Scale: { FIT: 3, CENTER_BOTH: 1 } }));

import { describeCourt, WORLD } from './court';
import { createSmoother, SMOOTHING_TUNING, type SmoothingConfig } from './smoothing';

const CFG: SmoothingConfig = { carriedBall: true, athleteBlendTicks: 6 };
const preset = PRESETS[0]!;
const dist = (a: Vec, b: Vec): number => Math.hypot(a.x - b.x, a.y - b.y);
const rot = (v: Vec, a: number): Vec => ({
  x: v.x * Math.cos(a) - v.y * Math.sin(a),
  y: v.x * Math.sin(a) + v.y * Math.cos(a),
});

// ---- scripted AI-vs-AI match helpers -------------------------------------------------------

function spectateMatch(seed = 7): MatchState {
  return createMatch(preset, { humans: [], seed, difficulty: { home: 'pro', away: 'pro' } });
}

/** Advance one tick, optionally rewriting one athlete's intent (a mispredicted remote input). */
function step(s: MatchState, override?: { id: number; move: Vec }): void {
  const cpu = new Map<number, Intent>(buildCpuIntents(s, { controlHome: true }));
  if (override) cpu.set(override.id, { move: override.move });
  stepMatch(s, aiHumans(s, cpu), cpu);
}

/**
 * First tick after warm-up with a carrier that is clearly moving. Returns the state at T-1.
 * The default seed is chosen so that no check lands inside the scenario's short tail: those tests
 * measure smoothing, not tackles, and a check changes the truth timeline by a ball spill. Re-pick
 * the seed if AI decisions change and the "within 12 ticks" test starts failing.
 */
function warmToMovingCarrier(seed = 11): { state: MatchState; history: MatchState[] } {
  const s = spectateMatch(seed);
  const history: MatchState[] = [];
  for (let i = 0; i < 4000; i += 1) {
    step(s);
    history.push(structuredClone(s));
    const c = s.athletes.find((a) => a.id === s.ball.carrierId);
    if (i > 90 && c && Math.hypot(c.velocity.x, c.velocity.y) > 2 && s.phase === 'playing') {
      return { state: s, history };
    }
  }
  throw new Error('no moving carrier found');
}

type Frame = { state: MatchState; truth: MatchState };

/**
 * The displayed (predicted head) sequence of a rollback client around one wrong guess: `k` ticks
 * where the carrier's input was guessed rotated by `angle`, then the corrected true timeline.
 * Each entry also carries the true state at the same tick for tracking-error checks.
 */
function mispredictedSequence(k: number, angle: number, tail = 20): Frame[] {
  const { state: base } = warmToMovingCarrier();
  const carrierId = base.ball.carrierId!;
  const intended = buildCpuIntents(base, { controlHome: true }).get(carrierId)!.move;
  const truth = structuredClone(base);
  const wrong = structuredClone(base);
  const out: Frame[] = [{ state: structuredClone(base), truth: structuredClone(base) }];
  for (let i = 0; i < k; i += 1) {
    step(truth);
    step(wrong, { id: carrierId, move: rot(intended, angle) });
    out.push({ state: structuredClone(wrong), truth: structuredClone(truth) });
  }
  for (let i = 0; i < tail; i += 1) {
    step(truth);
    out.push({ state: structuredClone(truth), truth: structuredClone(truth) });
  }
  return out;
}

const rendered = (state: MatchState, view?: ReturnType<ReturnType<typeof createSmoother>['update']>) =>
  describeCourt(state, view ? { smoothing: view } : {});

// ---- (a) off = exactly today ----------------------------------------------------------------

describe('smoothing off', () => {
  it('renders exactly the state for every tick of a real spectate match (golden)', () => {
    const s = spectateMatch(11);
    let prev: RenderFrame['prev'] | null = null;
    for (let i = 0; i < 900; i += 1) {
      step(s);
      const scene = describeCourt(s);
      for (const a of s.athletes) {
        const t = scene.tokens.find((x) => x.id === a.id)!;
        expect(t.x).toBe(a.position.x + WORLD.offsetX);
        expect(t.y).toBe(a.position.y + WORLD.offsetY);
      }
      expect(scene.ball.x).toBe(s.ball.position.x + WORLD.offsetX);
      expect(scene.ball.y).toBe(s.ball.position.y + WORLD.offsetY);
      if (prev) {
        // A frame without `smoothing` interpolates exactly as before.
        const frame: RenderFrame = { alpha: 0.5, prev };
        const lerped = describeCourt(s, { frame });
        const p = prev.ball;
        expect(lerped.ball.x).toBeCloseTo((p.x + s.ball.position.x) / 2 + WORLD.offsetX, 9);
      }
      prev = {
        athletes: new Map(s.athletes.map((a) => [a.id, { ...a.position }])),
        ball: { ...s.ball.position },
      };
    }
  });

  it('an empty smoothing view changes nothing', () => {
    const s = fixtureMatch(preset);
    const view = { athleteOffsets: new Map(), carriedDir: null, ballOffset: { x: 0, y: 0 } };
    expect(describeCourt(s, { smoothing: view })).toEqual(describeCourt(s));
  });
});

// ---- (b) mispredicted facing ----------------------------------------------------------------

describe('carried ball under a mispredicted facing', () => {
  const maxBallMove = (seq: Frame[], smooth: boolean): number => {
    const sm = createSmoother();
    let prev: Vec | null = null;
    let max = 0;
    for (const f of seq) {
      const sc = rendered(f.state, smooth ? sm.update(f.state, CFG) : undefined);
      if (prev && f.state.ball.carrierId !== null) max = Math.max(max, dist(prev, sc.ball));
      prev = { x: sc.ball.x, y: sc.ball.y };
    }
    return max;
  };

  for (const k of [1, 2, 3]) {
    for (const angle of [Math.PI / 4, Math.PI / 2, Math.PI]) {
      it(`keeps the carried ball under 6 units per frame (flip ${k} tick(s), ${Math.round((angle * 180) / Math.PI)} deg)`, () => {
        const seq = mispredictedSequence(k, angle);
        const smoothed = maxBallMove(seq, true);
        expect(smoothed).toBeLessThan(6);
        // And the scenario is meaningful: unsmoothed, a wide flip does pop.
        if (angle >= Math.PI / 2) expect(maxBallMove(seq, false)).toBeGreaterThan(smoothed);
      });
    }
  }

  it('shows the 90 degree wrong guess as a pop today and not with smoothing', () => {
    const seq = mispredictedSequence(2, Math.PI / 2);
    expect(maxBallMove(seq, false)).toBeGreaterThanOrEqual(6);
    expect(maxBallMove(seq, true)).toBeLessThan(6);
  });

  it('returns the displayed ball and athletes to the truth within 12 ticks of the correction', () => {
    for (const angle of [Math.PI / 2, Math.PI]) {
      const seq = mispredictedSequence(3, angle, 20);
      const sm = createSmoother();
      let lastErr = Infinity;
      seq.forEach((f, i) => {
        const view = sm.update(f.state, CFG);
        const sc = rendered(f.state, view);
        const ref = rendered(f.truth);
        if (i === seq.length - 1) {
          lastErr = dist(sc.ball, ref.ball);
          for (const t of sc.tokens) {
            const r = ref.tokens.find((x) => x.id === t.id)!;
            expect(dist(t, r)).toBeLessThan(0.01);
          }
        }
        // 3 wrong ticks + 12 to settle; everything after is the true timeline.
        if (i >= 1 + 3 + 12) expect(dist(sc.ball, ref.ball)).toBeLessThan(0.5);
      });
      expect(lastErr).toBeLessThan(0.01);
    }
  });

  it('keeps the 16 unit carry distance from the displayed carrier', () => {
    const seq = mispredictedSequence(3, Math.PI / 2);
    const sm = createSmoother();
    for (const f of seq) {
      const view = sm.update(f.state, CFG);
      const sc = rendered(f.state, view);
      if (!view.carriedDir || f.state.ball.carrierId === null) continue;
      const t = sc.tokens.find((x) => x.id === f.state.ball.carrierId)!;
      expect(dist(sc.ball, t)).toBeCloseTo(HITBOX.carryOffset, 6);
    }
  });

  it('draws the carried ball on the true position when the carrier faces steadily', () => {
    const { history } = warmToMovingCarrier();
    const sm = createSmoother();
    for (const s of history.slice(-30)) {
      const sc = rendered(s, sm.update(s, CFG));
      if (s.ball.carrierId === null) continue;
      // Only a real facing change may differ from the truth, and then by at most the swing.
      expect(dist(sc.ball, rendered(s).ball)).toBeLessThanOrEqual(SMOOTHING_TUNING.carriedSnapDistance);
    }
  });
});

// ---- (c) release does not lag the real ball -------------------------------------------------

describe('release, pass and shot', () => {
  /** A real release, with the displayed carry direction forced off by a wrong-guess blip. */
  function releaseSequence(): { frames: Frame[]; releaseIndex: number } {
    const s = spectateMatch(3);
    const states: MatchState[] = [];
    let releaseAt = -1;
    for (let i = 0; i < 6000 && releaseAt < 0; i += 1) {
      const carriedBefore = s.ball.carrierId !== null;
      step(s);
      states.push(structuredClone(s));
      const speed = Math.hypot(s.ball.velocity.x, s.ball.velocity.y);
      if (carriedBefore && s.ball.carrierId === null && speed >= 6 && i > 120) releaseAt = states.length - 1;
    }
    if (releaseAt < 3) throw new Error('no pass/shot release found');
    // The ball stays free for the checks below: stop at the next pickup.
    for (let i = 0; i < 8; i += 1) {
      step(s);
      if (s.ball.carrierId !== null) break;
      states.push(structuredClone(s));
    }
    const frames = states.slice(releaseAt - 3, releaseAt + 8).map((st) => ({ state: st, truth: st }));
    // Wrong guess on the two ticks before the release: the carrier faces 90 degrees off.
    for (const f of frames.slice(0, 3)) {
      const c = f.state.athletes.find((a) => a.id === f.state.ball.carrierId);
      if (c) {
        f.state = structuredClone(f.state);
        const cc = f.state.athletes.find((a) => a.id === c.id)!;
        cc.facing = rot(cc.facing, Math.PI / 2);
      }
    }
    return { frames, releaseIndex: 3 };
  }

  it('fades the leftover offset to the real ball in at most 2 ticks, never growing', () => {
    const { frames, releaseIndex } = releaseSequence();
    const sm = createSmoother();
    const errors = frames.map((f) => {
      const sc = rendered(f.state, sm.update(f.state, CFG));
      return dist(sc.ball, rendered(f.truth).ball);
    });
    // Continuous at the release tick, then non-increasing, zero within the blend window.
    for (let i = releaseIndex + 1; i < errors.length; i += 1) {
      expect(errors[i]!).toBeLessThanOrEqual(errors[i - 1]! + 1e-9);
    }
    expect(errors[releaseIndex + SMOOTHING_TUNING.releaseBlendTicks]!).toBeLessThan(1e-9);
    expect(errors.at(-1)!).toBe(0);
  });

  it('never trails the real ball by more than the offset it started with', () => {
    const { frames, releaseIndex } = releaseSequence();
    const sm = createSmoother();
    let start = 0;
    frames.forEach((f, i) => {
      const sc = rendered(f.state, sm.update(f.state, CFG));
      const err = dist(sc.ball, rendered(f.truth).ball);
      if (i === releaseIndex) start = err;
      if (i > releaseIndex) expect(err).toBeLessThanOrEqual(start + 1e-9);
    });
    expect(start).toBeLessThan(SMOOTHING_TUNING.carriedSnapDistance);
  });

  it('draws a free ball exactly where it is (corrections show immediately)', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    s.ball.position = { x: 300, y: 200 };
    s.ball.velocity = { x: 9, y: 0 };
    const view = sm.update(s, CFG);
    expect(view.carriedDir).toBeNull();
    expect(view.ballOffset).toEqual({ x: 0, y: 0 });
    const sc = rendered(s, view);
    expect(sc.ball.x).toBe(300 + WORLD.offsetX);
    // A 40 unit free-ball correction is drawn at once too.
    s.ball.position = { x: 340, y: 200 };
    expect(rendered(s, sm.update(s, CFG)).ball.x).toBe(340 + WORLD.offsetX);
  });
});

// ---- athlete corrections and snap rules (d) -------------------------------------------------

describe('athlete corrections', () => {
  const athleteOf = (s: MatchState, id: number) => s.athletes.find((a) => a.id === id)!;
  const shown = (s: MatchState, view: ReturnType<ReturnType<typeof createSmoother>['update']>, id: number) =>
    rendered(s, view).tokens.find((t) => t.id === id)!;

  it('ignores corrections under 2 units (shown at once)', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    athleteOf(s, 3).position.x += 1.5;
    const view = sm.update(s, CFG);
    expect(view.athleteOffsets.size).toBe(0);
  });

  it('blends a 10 unit correction over the configured ticks without a visible pop', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    const a = athleteOf(s, 3);
    const start = { ...a.position };
    sm.update(s, CFG);
    s.tick = 2;
    a.position = { x: start.x + 10, y: start.y };
    let view = sm.update(s, CFG);
    // The correction frame still draws where the athlete was.
    expect(shown(s, view, 3).x).toBeCloseTo(start.x + WORLD.offsetX, 9);
    let last = shown(s, view, 3).x;
    for (let i = 0; i < CFG.athleteBlendTicks; i += 1) {
      s.tick += 1;
      view = sm.update(s, CFG);
      const x = shown(s, view, 3).x;
      expect(x - last).toBeLessThan(2.5); // eases in ~10/6 per tick, never jumps
      expect(x).toBeGreaterThanOrEqual(last);
      last = x;
    }
    expect(last).toBeCloseTo(start.x + 10 + WORLD.offsetX, 9);
    expect(view.athleteOffsets.size).toBe(0);
  });

  it('keeps blending through repeated render frames within one tick', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    athleteOf(s, 3).position.x += 10;
    const a = sm.update(s, CFG).athleteOffsets.get(3)!;
    const b = sm.update(s, CFG).athleteOffsets.get(3)!;
    expect(b).toEqual(a); // time only moves with the tick
  });

  it('detects a correction inside the same tick (rollback to the same head)', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 5;
    sm.update(s, CFG);
    athleteOf(s, 4).position.y += 8;
    expect(sm.update(s, CFG).athleteOffsets.get(4)?.y).toBeCloseTo(-8, 9);
  });

  it('does not treat ordinary motion as a correction', () => {
    const s = spectateMatch(5);
    const sm = createSmoother();
    let corrections = 0;
    for (let i = 0; i < 1200; i += 1) {
      step(s);
      if (s.phase !== 'playing') continue;
      corrections += sm.update(s, CFG).athleteOffsets.size;
    }
    // Checks and strips are real sim events, so a few are fine; steady running must not trip it.
    expect(corrections).toBeLessThan(60);
  });
});

describe('stalled clock (match not stepping)', () => {
  const athleteOf = (s: MatchState, id: number) => s.athletes.find((a) => a.id === id)!;
  const STEP_MS = 1000 / 60;

  it('keeps fading a blend by wall-clock time while state.tick does not advance', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG, 0);
    s.tick = 2;
    athleteOf(s, 3).position.x += 10;
    expect(sm.update(s, CFG, 16).athleteOffsets.get(3)?.x).toBeCloseTo(-10, 9);
    // The tick is stuck (waiting on the opponent); render frames keep coming.
    let last = 10;
    for (let t = 32; t <= 16 + STEP_MS * 6 + 20; t += 16) {
      const off = sm.update(s, CFG, t).athleteOffsets.get(3)?.x ?? 0;
      expect(Math.abs(off)).toBeLessThanOrEqual(last + 1e-9);
      last = Math.abs(off);
    }
    expect(last).toBe(0);
  });

  it('without a clock the blend still only moves with ticks (offline behaviour unchanged)', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    athleteOf(s, 3).position.x += 10;
    const a = sm.update(s, CFG).athleteOffsets.get(3)!;
    expect(sm.update(s, CFG).athleteOffsets.get(3)).toEqual(a);
  });

  it('fades at the same rate with two render frames per tick (120 Hz)', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG, 0);
    s.tick = 2;
    athleteOf(s, 3).position.x += 12;
    sm.update(s, CFG, STEP_MS / 2);
    sm.update(s, CFG, STEP_MS);
    s.tick = 3;
    // The correction landed at t = 0.5 tick; one tick of wall-clock time later it has faded 1/6.
    expect(sm.update(s, CFG, STEP_MS * 1.5).athleteOffsets.get(3)?.x).toBeCloseTo(-10, 6);
  });

  it('does not double count: a ticking match decays by ticks, not extra wall-clock time', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG, 0);
    s.tick = 2;
    athleteOf(s, 3).position.x += 12;
    sm.update(s, CFG, STEP_MS);
    s.tick = 3;
    // One tick later: 12 * (6 - 1) / 6 = 10.
    expect(sm.update(s, CFG, STEP_MS * 2).athleteOffsets.get(3)?.x).toBeCloseTo(-10, 6);
  });
});

describe('snap rules', () => {
  const athleteOf = (s: MatchState, id: number) => s.athletes.find((a) => a.id === id)!;

  it('snaps an athlete error beyond the cap instead of blending', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    athleteOf(s, 3).position.x += SMOOTHING_TUNING.athleteSnapDistance + 1;
    expect(sm.update(s, CFG).athleteOffsets.size).toBe(0);
  });

  it('snaps on a new match (seed change)', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    athleteOf(s, 3).position.x += 10;
    expect(sm.update(s, CFG).athleteOffsets.size).toBe(1);
    const next = fixtureMatch(preset, { seed: 99 });
    next.tick = 3;
    expect(sm.update(next, CFG).athleteOffsets.size).toBe(0);
  });

  it('snaps on a seek (tick gap beyond the cap, forward or back)', () => {
    for (const jump of [SMOOTHING_TUNING.maxTickGap + 1, -(SMOOTHING_TUNING.maxTickGap + 1)]) {
      const s = fixtureMatch(preset);
      const sm = createSmoother();
      s.tick = 100;
      sm.update(s, CFG);
      s.tick = 101;
      athleteOf(s, 3).position.x += 10;
      expect(sm.update(s, CFG).athleteOffsets.size).toBe(1);
      s.tick = 101 + jump;
      athleteOf(s, 3).position.x += 10;
      expect(sm.update(s, CFG).athleteOffsets.size).toBe(0);
    }
  });

  it('snaps on goal, kickoff and full time (phase changes) and holds nothing during them', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    athleteOf(s, 3).position.x += 10;
    expect(sm.update(s, CFG).athleteOffsets.size).toBe(1);
    s.phase = 'goal';
    s.tick = 3;
    expect(sm.update(s, CFG).athleteOffsets.size).toBe(0);
    // Kickoff: everyone teleports to the spawn slots and play resumes.
    s.phase = 'playing';
    s.tick = 4;
    athleteOf(s, 3).position = { ...athleteOf(s, 3).spawn };
    const view = sm.update(s, CFG);
    expect(view.athleteOffsets.size).toBe(0);
    expect(view.carriedDir).toBeNull();
    s.phase = 'finished';
    s.tick = 5;
    expect(sm.update(s, CFG).athleteOffsets.size).toBe(0);
  });

  it('snaps the carried ball when direction swing plus carrier offset exceeds the cap', () => {
    const s = fixtureMatch(preset);
    const carrier = athleteOf(s, 2);
    const carry = (facing: Vec) => {
      carrier.facing = facing;
      s.ball.carrierId = carrier.id;
      s.ball.position = {
        x: carrier.position.x + facing.x * HITBOX.carryOffset,
        y: carrier.position.y + facing.y * HITBOX.carryOffset,
      };
    };
    carry({ x: -1, y: 0 });
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    // A 24 unit carrier correction (blended) plus a 180 degree facing flip would put the
    // displayed ball 56 units off. Past the cap it snaps the direction, leaving only the offset.
    carrier.position = { x: carrier.position.x + 24, y: carrier.position.y };
    carry({ x: 1, y: 0 });
    const view = sm.update(s, CFG);
    expect(view.carriedDir).toEqual({ x: 1, y: 0 });
    const sc = rendered(s, view);
    expect(dist(sc.ball, rendered(s).ball)).toBeLessThanOrEqual(SMOOTHING_TUNING.carriedSnapDistance + 1e-9);
  });

  it('does nothing for the carried ball when carriedBall is off', () => {
    const s = fixtureMatch(preset);
    const carrier = athleteOf(s, 2);
    s.ball.carrierId = carrier.id;
    const sm = createSmoother();
    s.tick = 1;
    expect(sm.update(s, { carriedBall: false, athleteBlendTicks: 6 }).carriedDir).toBeNull();
  });

  it('reset() forgets everything', () => {
    const s = fixtureMatch(preset);
    const sm = createSmoother();
    s.tick = 1;
    sm.update(s, CFG);
    s.tick = 2;
    athleteOf(s, 3).position.x += 10;
    sm.update(s, CFG);
    sm.reset();
    s.tick = 3;
    expect(sm.update(s, CFG).athleteOffsets.size).toBe(0);
  });
});
