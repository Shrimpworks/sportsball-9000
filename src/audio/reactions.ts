// Follow fresh shots. Infer saves from possession and near misses from end-wall rebounds.
import { COURT, GOAL_BOTTOM, GOAL_CREASE_MARGIN, GOAL_TOP, MATCH_TICKS, TICKS_PER_SECOND } from '../game/config';
import { eventsBetween } from '../game/match';
import type { MatchEvent, MatchState, Team } from '../game/types';
import { FINAL_SECONDS, type AudioView } from './director';
import { BreakReader } from './breaks';

export type Reaction = 'miss' | 'block' | 'halfway' | 'counter' | 'tackle';
type Flight = { team: Team; goalX: number; insidePost: number; tick: number; beyondReach: boolean };

// Longest Theatrical call ends 788 ms after impact, including the 140 ms lead-in.
const CALL_TICKS = Math.ceil(0.8 * TICKS_PER_SECOND);
const COUNTDOWN = FINAL_SECONDS * TICKS_PER_SECOND;
const KEEPER_REACH = 18;
const HALFWAY = MATCH_TICKS / 2;
// Allow round-off from reconstructing an exact boundary hit after several ticks.
const EPSILON = 1e-9;

type Output = { react(kind: Reaction, seed: number, tick: number): boolean; stopReaction(reason?: 'shot'): void };

export class ShotReader {
  private flight?: Flight;
  private seed?: number;
  private tick = -1;
  private next = 0;
  private nextExtra = 0;
  private nextTackle = 0;
  private voiceUntil = 0;
  private previousClock?: number;
  private halfwayPending = false;
  private readonly breaks = new BreakReader();

  constructor(private readonly output?: Output) {}

  private clearPlay(): void {
    this.flight = undefined;
    this.halfwayPending = false;
    this.breaks.reset();
  }

  reset(): void {
    this.clearPlay();
    this.seed = undefined;
    this.tick = -1;
    this.next = this.nextExtra = this.nextTackle = this.voiceUntil = 0;
    this.previousClock = undefined;
  }

  update(view: AudioView): Reaction | undefined {
    if (view.scene === 'reconnecting') {
      this.clearPlay();
      this.output?.stopReaction();
      return;
    }
    const s = view.state;
    if (!s || view.scene === 'menu' || view.scene === 'lobby') {
      this.reset();
      return;
    }
    if (s.seed !== this.seed || s.tick < this.tick - 120) {
      this.reset();
      this.seed = s.seed;
      this.tick = s.tick - 1;
    }
    const gap = s.tick - this.tick;
    const left = s.ticksRemaining;
    const crossed = this.previousClock !== undefined && this.previousClock > HALFWAY && left <= HALFWAY;
    this.previousClock = Math.min(this.previousClock ?? Infinity, left);
    // A reconnect is a quiet baseline. Forget unfinished plays, but deadlines
    // from accepted calls still belong to this match's confirmed clock.
    if (view.discontinuity || view.scene !== 'match' || s.phase === 'finished' || (view.speed ?? 1) > 1 ||
        (view.confirmedTick ?? s.tick) < s.tick || gap < 0 || gap > 6) {
      this.output?.stopReaction();
      this.clearPlay();
      this.tick = Math.max(this.tick, s.tick);
      return;
    }
    if (!gap) return;
    if (crossed) this.halfwayPending = true;
    // A goal freezes the clock. Keep the crossing, but let goal and kickoff music finish.
    if (s.phase === 'goal') {
      this.tick = s.tick;
      this.flight = undefined;
      this.breaks.reset();
      this.output?.stopReaction();
      return;
    }
    const events = eventsBetween(s, this.tick, s.tick);
    this.tick = s.tick;
    const extra = this.breaks.update(s, events);
    const shot = this.shot(s, events, gap);
    if (shot || this.flight || s.tick < this.voiceUntil || events.some((e) => e.type === 'shot')) return shot;

    // A recent save or musical phrase may finish just after the clock crosses 45.
    if (this.halfwayPending) {
      if (left < HALFWAY - 2 * TICKS_PER_SECOND) this.halfwayPending = false;
      else {
        const call = this.call(s, 'halfway');
        if (call) this.halfwayPending = false;
        return call;
      }
    }
    if (!extra || s.tick < this.nextExtra || left <= COUNTDOWN ||
        (left > HALFWAY && left <= HALFWAY + TICKS_PER_SECOND)) return;
    if (extra === 'tackle' && s.tick < this.nextTackle) return;
    return this.call(s, extra);
  }

  private shot(s: Readonly<MatchState>, events: readonly MatchEvent[], gap: number): Reaction | undefined {
    const flight = this.flight;
    this.flight = undefined;
    if (events.length) {
      const freshShot = events.some((e) => e.type === 'shot' && !e.clearance);
      if (freshShot) this.output?.stopReaction('shot');
      // A defender may collect and release between frames. Only the first release
      // immediately after a tracked on-target flight can confirm that hidden catch.
      const first = events[0]!;
      if (flight && !freshShot && gap > 1 && gap <= 3 && first.tick > s.tick - gap + 1 && first.athleteId !== null &&
          (first.type === 'pass' || (first.type === 'shot' && first.clearance))) {
        return this.block(s, flight, first.athleteId, first);
      }
      const e = events.at(-1)!;
      if (e.type !== 'shot' || !e.team || e.clearance || s.tick - e.tick > 3) return;
      const goalX = e.team === 'home' ? COURT.width : 0;
      const { position: p, velocity: v, carrierId } = s.ball;
      const dx = goalX - p.x;
      if (carrierId !== null || Math.abs(e.x - goalX) > COURT.width / 3 ||
          dx * v.x <= 0 || Math.abs(v.x) < 8 || Math.hypot(v.x, v.y) < 11) return;
      const y = p.y + dx * v.y / v.x;
      const insidePost = Math.min(y - GOAL_TOP, GOAL_BOTTOM - y);
      const keeper = s.athletes.find((a) => a.team !== e.team && a.role === 'keeper')?.position;
      // Perpendicular distance from the keeper at first observation to the incoming line.
      const beyondReach = !!keeper &&
        Math.abs((keeper.x - p.x) * v.y - (keeper.y - p.y) * v.x) > KEEPER_REACH * Math.hypot(v.x, v.y);
      this.flight = { team: e.team, goalX, insidePost, tick: e.tick, beyondReach };
      return;
    }
    if (!flight || s.tick - flight.tick > 32) return;
    const { carrierId, position: p, velocity: v } = s.ball;
    if (carrierId !== null) return this.block(s, flight, carrierId);
    if (Math.hypot(v.x, v.y) < 6) return;
    if ((flight.team === 'home' ? v.x : -v.x) < 0) {
      const dx = flight.goalX - p.x;
      if (Math.abs(dx) > 14 * gap) return;
      // Friction scales both velocity components equally after the reflection.
      // Trace the outgoing line back to the end wall, even across skipped frames.
      const hitY = p.y + dx * v.y / v.x;
      const outside = Math.max(GOAL_TOP - hitY, hitY - GOAL_BOTTOM);
      if (outside >= -EPSILON && outside <= GOAL_CREASE_MARGIN + EPSILON) return this.call(s, 'miss');
      return;
    }
    this.flight = flight;
  }

  private block(s: Readonly<MatchState>, f: Flight, id: number, release?: { x: number; y: number }): Reaction | undefined {
    const defender = s.athletes.find((a) => a.id === id);
    if (!defender || defender.team === f.team) return;
    const { x, y } = release ?? defender.position;
    if (s.tick - f.tick > 32 || f.insidePost <= 0 || Math.abs(x - f.goalX) > 110 ||
        y < GOAL_TOP - KEEPER_REACH || y > GOAL_BOTTOM + KEEPER_REACH) return;
    if (defender.role === 'keeper' && f.insidePost > KEEPER_REACH && !f.beyondReach) return;
    return this.call(s, 'block');
  }

  private call(s: Readonly<MatchState>, kind: Reaction): Reaction | undefined {
    const left = s.ticksRemaining;
    const primary = kind === 'miss' || kind === 'block';
    if ((primary && s.tick < this.next) || left <= CALL_TICKS || (left > COUNTDOWN && left <= COUNTDOWN + CALL_TICKS)) return;
    // Cooldown runs impact to impact, and a suppressed call never spends it.
    if (this.output && !this.output.react(kind, s.seed, s.tick)) return;
    this.voiceUntil = s.tick + TICKS_PER_SECOND;
    if (primary) this.next = s.tick + 6 * TICKS_PER_SECOND;
    // A heavy check can launch a fast break. Let that call through once the
    // voice clears, while spacing the tackles themselves fifteen seconds apart.
    if (kind === 'tackle') this.nextTackle = s.tick + 15 * TICKS_PER_SECOND;
    else this.nextExtra = Math.max(this.nextExtra, s.tick + (primary ? 2 : 8) * TICKS_PER_SECOND);
    return kind;
  }
}
