// Visual smoothing for rollback netcode (presentation only; the simulation is untouched).
//
// A rollback client renders a predicted head state that is occasionally rewritten when a late
// input arrives. Two things look bad: (1) the CARRIED ball sits `carryOffset` ahead of its carrier
// along `facing`, so one tick of mispredicted facing swings it by 6+ units; (2) an athlete whose
// position is corrected pops. This module keeps a render-space offset per athlete and a smoothed
// carry direction for the ball, so the court can draw `true + offset` while the true state stays
// authoritative. A free ball is never smoothed (it moves ~9 units/tick; easing it looks worse).
//
// Online only: the court applies this when `RenderFrame.smoothing` is set. Off = exactly the state.
import { STEP_MS } from '../game/config';
import { HITBOX } from '../game/match';
import type { MatchState, RenderSmoothing, Vec } from '../game/types';

export type SmoothingConfig = RenderSmoothing;

/** Tuning, in logical units and ticks. */
export const SMOOTHING_TUNING = {
  /** An athlete position jump at least this large (beyond prediction) is blended, not shown at once. */
  minAthleteCorrection: 2,
  /** Displayed-vs-true athlete error beyond this snaps (teleports, kickoff, bad desync). */
  athleteSnapDistance: 24,
  /** Max rotation of the displayed carry direction toward the true facing, radians per tick. */
  carriedTurnRate: 0.15,
  /** Displayed-vs-true carried-ball distance beyond this snaps (the carry diameter: only a stack of direction swing plus athlete offset gets there). */
  carriedSnapDistance: 32,
  /** The ball counts as carried only within this distance of carrier + facing * carryOffset. */
  attachTolerance: 3,
  /** Ticks over which the leftover carried-ball offset fades after release, pass or shot. */
  releaseBlendTicks: 2,
  /** Most wall-clock time (in ticks) one update may fade while the tick is stuck. */
  maxClockTicks: 4,
  /** A tick jump larger than this (either way) is a seek or a new match: snap everything. */
  maxTickGap: 12,
} as const;

/** What the court needs to draw one frame. All vectors are in court space. */
export type SmoothingView = {
  /** Render-space offset to add to each athlete's (interpolated) position. Absent = none. */
  athleteOffsets: ReadonlyMap<number, Vec>;
  /** Displayed unit direction from the carrier to the ball; null when the ball is not smoothed. */
  carriedDir: Vec | null;
  /** Offset to add to a free ball for the few ticks after a release; zero otherwise. */
  ballOffset: Vec;
};

export interface Smoother {
  /**
   * Advance with the latest true state. Safe to call every render frame; time moves with `tick`.
   * `nowMs` (any monotonic clock) additionally lets blends keep fading while the tick is stuck,
   * for example a rollback client waiting on the opponent. Omit it for tick-only time.
   */
  update(state: Readonly<MatchState>, config: SmoothingConfig, nowMs?: number): SmoothingView;
  /** Forget everything (next update snaps). */
  reset(): void;
}

type AthleteTrack = { pos: Vec; vel: Vec; offset: Vec; left: number };

const ZERO: Vec = { x: 0, y: 0 };
const len = (v: Vec): number => Math.hypot(v.x, v.y);

function rotateToward(from: Vec, to: Vec, maxAngle: number): Vec {
  const a = Math.atan2(from.y, from.x);
  const b = Math.atan2(to.y, to.x);
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  if (Math.abs(d) <= maxAngle) return { x: to.x, y: to.y };
  const next = a + Math.sign(d) * maxAngle;
  return { x: Math.cos(next), y: Math.sin(next) };
}

function unit(v: Vec): Vec {
  const l = len(v);
  return l > 1e-9 ? { x: v.x / l, y: v.y / l } : { x: 1, y: 0 };
}

export function createSmoother(): Smoother {
  const T = SMOOTHING_TUNING;
  let tracks = new Map<number, AthleteTrack>();
  let seed: number | null = null;
  let lastTick = 0;
  let lastNow: number | null = null;
  let lastPhase: MatchState['phase'] | null = null;
  let carrierId: number | null = null;
  let dir: Vec = { x: 1, y: 0 };
  let carriedBallOffset: Vec = ZERO; // displayed minus true ball while carried (last tick)
  let tail: { offset: Vec; left: number } | null = null;
  let view: SmoothingView = { athleteOffsets: new Map(), carriedDir: null, ballOffset: ZERO };

  const reset = (): void => {
    tracks = new Map();
    lastNow = null;
    seed = null;
    lastPhase = null;
    carrierId = null;
    tail = null;
    carriedBallOffset = ZERO;
    view = { athleteOffsets: new Map(), carriedDir: null, ballOffset: ZERO };
  };

  return {
    reset,
    update(state, config, nowMs) {
      const dtRaw = state.tick - lastTick;
      const seek = seed !== null && (seed !== state.seed || Math.abs(dtRaw) > T.maxTickGap);
      const phaseChange = lastPhase !== null && state.phase !== lastPhase;
      if (seek || phaseChange || state.phase !== 'playing') {
        // New match, seek, kickoff/stoppage/full time: show the truth.
        reset();
        seed = state.seed;
        lastTick = state.tick;
        lastPhase = state.phase;
        for (const a of state.athletes) {
          tracks.set(a.id, { pos: { ...a.position }, vel: { ...a.velocity }, offset: ZERO, left: 0 });
        }
        return view;
      }
      const dt = Math.max(0, dtRaw);
      // Fade time: elapsed wall-clock time (in ticks) when a clock is supplied, otherwise ticks.
      // Wall-clock keeps a half-finished blend from freezing while the tick is stuck and cannot
      // double count on displays that render several frames per tick.
      const hadClock = lastNow !== null;
      const clock = hadClock && nowMs !== undefined
        ? Math.min(Math.max((nowMs - lastNow!) / STEP_MS, 0), T.maxClockTicks)
        : 0;
      if (nowMs !== undefined) lastNow = nowMs;
      const fade = nowMs !== undefined && hadClock ? clock : dt;
      const first = seed === null;
      seed = state.seed;
      lastTick = Math.max(lastTick, state.tick);
      lastPhase = state.phase;

      const offsets = new Map<number, Vec>();
      for (const a of state.athletes) {
        const prev = tracks.get(a.id);
        let offset = prev?.offset ?? ZERO;
        let left = prev?.left ?? 0;
        if (prev && !first) {
          // Fade the existing offset by the ticks that passed.
          if (fade > 0 && left > 0) {
            const steps = Math.min(fade, left);
            offset = {
              x: (offset.x * (left - steps)) / left,
              y: (offset.y * (left - steps)) / left,
            };
            left -= steps;
          }
          // Correction = how far the new true position is from where the old one was heading.
          const predicted = { x: prev.pos.x + prev.vel.x * dt, y: prev.pos.y + prev.vel.y * dt };
          const cx = a.position.x - predicted.x;
          const cy = a.position.y - predicted.y;
          if (Math.hypot(cx, cy) >= T.minAthleteCorrection) {
            // Keep drawing where we were; fade the difference out.
            const next = { x: offset.x - cx, y: offset.y - cy };
            if (len(next) > T.athleteSnapDistance) {
              offset = ZERO;
              left = 0;
            } else {
              offset = next;
              left = Math.max(1, Math.round(config.athleteBlendTicks));
            }
          }
        }
        tracks.set(a.id, { pos: { ...a.position }, vel: { ...a.velocity }, offset, left });
        if (offset.x !== 0 || offset.y !== 0) offsets.set(a.id, offset);
      }

      // Carried ball: smooth the carry direction; fade the leftover offset after release.
      // A release can leave carrierId set for a tick while the ball is already away: only an
      // attached ball (sitting on the carry point) is treated as carried.
      const holder =
        state.ball.carrierId === null
          ? undefined
          : state.athletes.find((a) => a.id === state.ball.carrierId);
      const carrier =
        holder &&
        Math.hypot(
          state.ball.position.x - (holder.position.x + holder.facing.x * HITBOX.carryOffset),
          state.ball.position.y - (holder.position.y + holder.facing.y * HITBOX.carryOffset),
        ) <= T.attachTolerance
          ? holder
          : undefined;
      let carriedDir: Vec | null = null;
      if (carrier && config.carriedBall) {
        const trueDir = unit(carrier.facing);
        if (carrierId !== carrier.id) {
          dir = trueDir; // new carrier or fresh pickup: no history to smooth
        } else if (dt > 0) {
          dir = rotateToward(dir, trueDir, T.carriedTurnRate * dt);
        }
        carrierId = carrier.id;
        const off = offsets.get(carrier.id) ?? ZERO;
        const swing = {
          x: off.x + HITBOX.carryOffset * (dir.x - trueDir.x),
          y: off.y + HITBOX.carryOffset * (dir.y - trueDir.y),
        };
        if (len(swing) > T.carriedSnapDistance) {
          dir = trueDir;
          carriedBallOffset = off;
        } else {
          carriedBallOffset = swing;
        }
        carriedDir = dir;
        tail = null;
      } else {
        if (carrierId !== null && !carrier && config.carriedBall) {
          // Released (pass, shot, strip): start fading what we were showing off the real ball.
          // The release tick itself still shows the full offset, so nothing snaps.
          tail = { offset: carriedBallOffset, left: T.releaseBlendTicks };
        } else if (tail && fade > 0) {
          tail.left -= fade;
          if (tail.left <= 0) tail = null;
        }
        carrierId = carrier ? carrier.id : null;
      }
      const ballOffset =
        tail && !carriedDir
          ? {
              x: (tail.offset.x * tail.left) / T.releaseBlendTicks,
              y: (tail.offset.y * tail.left) / T.releaseBlendTicks,
            }
          : ZERO;
      view = { athleteOffsets: offsets, carriedDir, ballOffset };
      return view;
    },
  };
}
