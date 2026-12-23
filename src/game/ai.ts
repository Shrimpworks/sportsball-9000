// Computer players (Worker B).
//
// One deterministic policy for both sides. It reads a public snapshot and emits the same
// movement/action intents a human produces; the simulation decides what actually happens.
// Never mutates the snapshot. A missing intent means idle.
//
// Skill comes from an AiProfile per side (see types.ts). All randomness is drawn statelessly
// from `noise(state.seed, ...)`, keyed by side-relative slot, tick or decision window, and a
// channel. Mirrored athletes (home i, away i+5) therefore draw the same noise, and the same
// setup and the same human intents replay the same match.

import { CENTER, COURT, DIFFICULTY_PROFILES, GOAL_BOTTOM, GOAL_LINE_X, GOAL_TOP, TEAMMATE_DIFFICULTY } from './config';
import { TUNING } from './match';
import { noise, signedNoise } from './rng';
import { attackPhase, findHole, passScore, BOX_SPOT_DEPTH, DEFAULT_AI_STYLE, type AiStyle, type AttackPhase, type Hole } from './ai-style';
import { mirrorId } from './symmetry';
import type { AiProfile, Intent, MatchSnapshot, MatchState, Team, Vec } from './types';

type AthleteView = MatchSnapshot['athletes'][number];

/**
 * Options for buildCpuIntents.
 * - `humans`: the teams that have a human player. For each, the athlete `state.controlledId[team]`
 *   is left out of the result (a team whose entry is null is fully AI). Default: ['home'] (solo
 *   play), or none with `controlHome` (spectate); online play passes ['home', 'away']. A team
 *   with a human plays at TEAMMATE_DIFFICULTY with compact support spacing, so a one-human and
 *   a two-human match are both fair mirrors.
 * - `profiles`: per-side AiProfile override. Default for a team without a human:
 *   DIFFICULTY_PROFILES[state.difficulty[team]].
 * - `controlHome`: no human at all; drive every athlete (AI-vs-AI spectate). Ignored when
 *   `humans` is given.
 */
export type CpuOptions = {
  humans?: readonly Team[];
  profiles?: Partial<Record<Team, AiProfile>>;
  controlHome?: boolean;
  /**
   * Tactical style per team (dev/internal; see docs/ai-styles.md). Default `standard` for both:
   * with no entry the AI is exactly the original. Never part of MatchState, MatchSetup or the
   * online wire format.
   */
  styles?: Partial<Record<Team, AiStyle>>;
};

// ---- Tuning (AI-owned; simulation speeds and ranges stay in match.ts) ----

/** A pursuer closer than this to the carrier has made contact and stops steering. */
const CONTACT_EPS = 0.5;
/** Stop steering when this close to a target, to avoid jitter. */
const ARRIVE_RADIUS = 4;
/** Ease off inside this distance of a positional target so momentum does not overshoot. */
const SLOW_RADIUS = 24;
/** Keep steering targets this far inside the boards. */
const BOARD_MARGIN = 20;
/** Average run speed the AI assumes when meeting a moving ball (units/tick); top speed less accel. */
const ASSUMED_RUN_SPEED = TUNING.fieldSpeed * 0.85;
/** Loose-ball friction per tick (simulation value). */
const BALL_FRICTION = TUNING.ballFriction;
/** How far ahead (ticks) a chaser predicts a moving ball. */
const MAX_LEAD_TICKS = 120;
/** Perceived positions lag reality by this fraction of reactionTicks. */
const PERCEPTION_LAG = 0.5;
/** Request a check when the opposing carrier is this close; kept well inside the sim's reach. */
export const CHECK_TRIGGER_RANGE = Math.min(26, TUNING.checkRange - 8);
/** Inside this distance of goal a carrier shoots at once; farther out only when threatened. */
const CLOSE_SHOT_RANGE = 220;
/** An opponent ahead within this distance makes a long shot worth taking now. */
const SHOT_THREAT_RADIUS = 100;
/** Do not shoot from nearly on the end line (bad angle). */
const MIN_SHOT_DEPTH = 40;
/** Aim this far inside the post. */
const AIM_INSET = 12;
/** An opponent outfielder this close on any side counts as pressure on the carrier. */
const PRESSURE_RADIUS = 55;
/** Under pressure, a pass may go this far back (depth) to an open teammate. */
const BACK_PASS_ALLOWANCE = 80;
/** No passes shorter than this. */
const MIN_PASS_DISTANCE = 40;
/** A pass lane is blocked by an opponent within this distance of the line to the receiver. */
const PASS_LANE_RADIUS = 18;
/** A teammate is open when no opponent is within this distance. */
const OPEN_RADIUS = 60;
/** Longest pass the AI attempts. */
const MAX_PASS_DISTANCE = 320;
/** An unpressured carrier considers a forward pass that gains at least this much depth... */
const PROACTIVE_PASS_GAIN = 60;
/** ...with this fraction of its pass willingness per decision. */
const PROACTIVE_PASS_FACTOR = 0.35;
/** Carrier starts sidestepping an opponent ahead within this distance. */
const AVOID_RADIUS = 80;
/** A carrier with no opponent ahead within this distance is breaking (may sprint). */
const BREAK_CLEAR_RADIUS = 120;
/** Never start a sprint below this stamina. */
const SPRINT_RESERVE = 0.25;
/** Outfielders never drop deeper than this from their own goal line. */
const MIN_FIELD_DEPTH = 70;
/** Defenders hold at least this far goal-side of the ball. */
const GOAL_SIDE_GAP = 40;
/** Defensive block moves up (+) or drops (-) by (pressAggression - 0.5) * this. */
const BLOCK_SHIFT = 60;
/** A second defender joins the press within pressAggression * this of the ball. */
const COVER_JOIN_RADIUS = 260;
/** Cover distance goal-side of the carrier: far at aggression 0, tight at 1. */
const COVER_GAP_LOOSE = 90;
const COVER_GAP_TIGHT = 34;
/** Attacking runners hold at least this far ahead of the ball. */
const RUN_AHEAD_GAP = 60;
/** Attacking runners stop this far short of the opposing goal line. */
const MAX_RUN_DEPTH = COURT.width - 90;
/** Keeper stands this far off its goal line. */
const KEEPER_LINE = 30;
/** With the ball this close (depth), a keeper steps up to skill * KEEPER_ADVANCE off its line. */
const KEEPER_ADVANCE_RANGE = 320;
const KEEPER_ADVANCE = 30;
/** Max positioning misjudgment (units) at keeperSkill 0, redrawn each decision. */
const KEEPER_MISREAD = 24;
/** Keeper stays this far inside each post. */
const KEEPER_POST_INSET = 12;
/** A loose ball moving toward goal faster than this (units/tick along x) is read as a shot. */
const KEEPER_SHOT_READ_SPEED = 2;
/** Keeper comes off its line for a loose ball within this depth of its goal line... */
const KEEPER_RUSH_DEPTH = 120;
/** ...and within this distance of the keeper (scaled by 0.5 + 0.5 * keeperSkill). */
const KEEPER_RUSH_RADIUS = 110;
/** Speed an opponent can close at when sprinting (units/tick); used for lane timing. */
const PRESS_SPEED = TUNING.fieldSpeed * TUNING.sprintMultiplier;
/** Speed an opponent is assumed to close on a receiver while the ball travels (units/tick). */
const CLOSE_SPEED = TUNING.fieldSpeed;
/**
 * Own-half arrival gate: projected clear space (units) around the receiver when the ball gets
 * there, after every opponent outfielder sprints for the ball's flight time. Scales with
 * buildUpIQ from a loose gate at 0.2 to 120 at 1.0.
 */
const BUILD_GAP_LOOSE = 40;
const BUILD_GAP_STRICT = 120;
/** Build-out option score: weight on projected space (capped) and on progress. */
const BUILD_GAP_WEIGHT = 0.5;
const BUILD_GAP_CAP = 150;
const BUILD_GAIN_WEIGHT = 1;
/** Below this buildUpIQ the build-out rules fall back to the plain pass rules. */
const BUILD_IQ_FLOOR = 0.3;
/** In the own third, receivers this far off center count as wide (preferred)... */
const BUILD_WIDE = 110;
/** ...and this close to center as central (penalized). */
const BUILD_CENTRAL = 80;
/** A receiver in grace with an opponent this close plays first-time or turns away. */
const FIRST_TIME_RADIUS = 75;
/** Long clearance: this far upfield, aimed at the board on the side away from pressure. */
const CLEAR_LONG = 420;
const CLEAR_BOARD_MARGIN = 40;
/*
 * Two support runs were measured and left out of Phase 1 because each raised own-third
 * turnovers by pulling a defender away from, or crowding, the own half:
 * - a build-out "show" spot beside an own-half carrier (1.76 -> 2.27-2.34 per team);
 * - a far-post runner once the ball is deep in the opponent half: own-third turnovers 1.72
 *   -> 2.00 per team and outfield box strips +0.12 per team, with goals already above baseline
 *   without it (4.28 vs 3.60 per match).
 * Phase 2 candidates, only with shapes that keep the own half covered.
 */
/** Shot-variety rules switch on at this attackVariety. */
const VARIETY_FLOOR = 0.3;
/** At this attackVariety and above, shooters read which way the keeper is moving. */
const KEEPER_READ_VARIETY = 0.7;
const KEEPER_READ_SPEED = 1;
/** Keeper outlet passes go to teammates no deeper than this. */
const KEEPER_OUTLET_DEPTH = 420;
/**
 * A keeper with the ball is swarmed when an opposing outfielder is within KEEPER_SWARM_RADIUS, or
 * two are within KEEPER_SWARM_CROWD_RADIUS: it then passes only to a receiver that is at least
 * KEEPER_SWARM_PASS_GAP clear on arrival and otherwise clears upfield at once.
 */
const KEEPER_SWARM_RADIUS = 110;
const KEEPER_SWARM_CROWD_RADIUS = 170;
const KEEPER_SWARM_PASS_GAP = 100;
/** Outlet choice favours a clear receiver (gap, capped) and punishes a long pass. */
const KEEPER_GAP_CAP = 100;
const KEEPER_DISTANCE_WEIGHT = 0.4;
/**
 * Patience: an AI keeper that is not swarmed and has no outlet may wait for one to open, but only
 * while `tick % PERIOD < WINDOW`. The AI keeps no state, so a periodic window is what bounds the
 * wait: a hold that starts anywhere ends within WINDOW ticks plus one decision, far below
 * TUNING.keeperHoldTicks. A keeper on a team with a human seat never waits (it only plays after the
 * human's hold ran out, or the human never held it): it releases at its first decision.
 */
const KEEPER_PATIENCE_PERIOD = 120;
const KEEPER_PATIENCE_WINDOW = 80;
/** Clearance sides whose clear space differs by less than this fall back to "away from the nearest opponent". */
const KEEPER_CLEAR_SIDE_MARGIN = 8;
/** Extra clearance aim error at keeperSkill 0 (radians). */
const CLEARANCE_ERROR = 0.5;

/** Noise channels, so independent decisions never share a draw. */
const CH = {
  phase: 1, mistake: 2, sprint: 3, pass: 4, proactive: 5, aim: 6, keeper: 7, checkPhase: 8, shotSide: 9, firstTime: 10,
  lane: 11, alarm: 14, wide: 15, numbers: 16, atkPass: 17, atkWing: 18,
} as const;

/*
 * Phase 2 rules were each measured alone (switchable ablation, 100-200 matches) and kept only if
 * net positive. Tried and dropped: a wide "show" spot beside an own-third carrier (raised own-third
 * turnovers and box goals again), a cut-back pass from wide in the final third, a switch of play
 * away from a crowded side, and holding wide shots for a cut inside (all three: no measurable
 * effect on goals, shots or variety).
 */
/** Time-to-check alarm: a closing presser inside this distance triggers an early safe pass. */
const ALARM_RADIUS = 100;
/** The alarm uses this fraction of the normal arrival gate (the ball is about to be lost anyway). */
const ALARM_GATE_FACTOR = 0.6;
/** Covering anchor sits this far goal-side of an own-third ball (ball depth under COVER_MAX_DEPTH). */
const COVER_BEHIND = 70;
const COVER_MAX_DEPTH = 380;
/** Lane centers (y) and the final-third turn-in depth. */
const LANE_Y = { top: 70, center: 270, bottom: 470 } as const;
const LANE_TURN_DEPTH = 680;
const LANE_LOOKAHEAD = 200;
/** Wing weight at attackVariety 0 and its gain per unit of attackVariety; center weight. */
const LANE_WING_BASE = 0.25;
const LANE_WING_GAIN = 0.5;
const LANE_CENTER_WEIGHT = 1.5;
/** Opponents ahead within this corridor half-width count against a lane. */
const LANE_CROWD_WIDTH = 90;
const LANE_CROWD_PENALTY = 0.6;
const LANE_WINDOW_TICKS = 100;
/** With level numbers a team breaks directly this often (per lane window); otherwise it builds. */
const EVEN_BREAK_RATE = 0.5;
/** A carrier already out wide this far keeps its wing; the preference grows with attackVariety. */
const LANE_STICKY_WIDE = 100;
const LANE_STICKY_GAIN = 8;
/** In the final third a carrier this far wide cuts inside toward a central shooting spot. */
const CUT_INSIDE_WIDE = 120;
/** Wide outlet: receiver this far off center, gaining at least this much depth, clear on arrival. */
const WIDE_RECEIVER = 120;
const WIDE_MIN_GAIN = 40;
const WIDE_GAP = 60;
/** Chance per decision, per unit of attackVariety, of sending an unpressured ball wide. */
const WIDE_RATE = 0.8;
/** Central runner's box spot. */
const RUNNER_DEPTH = 800;
const RUNNER_TRIGGER_DEPTH = 600;
/** ...and the ball must be at least this far off center. */
const RUNNER_WIDE = 120;

type Spacing = {
  /** Defensive depth as a fraction of each athlete's kickoff depth. */
  defScale: number;
  /** How far the defensive block follows the ball's depth. */
  defShift: number;
  /** Lane spread (fraction of kickoff offset from center line) when defending. */
  defWidth: number;
  /** Lane spread when attacking. */
  attWidth: number;
  /** How far the attacking block follows the ball's depth. */
  attShift: number;
  /** Lateral slide toward the ball. */
  ySlide: number;
};

/** Two spacing profiles from the matchup preset; the same policy uses either. */
const SPACING: Record<'press' | 'compact', Spacing> = {
  press: { defScale: 1, defShift: 0.5, defWidth: 0.9, attWidth: 1.3, attShift: 0.6, ySlide: 0.3 },
  compact: { defScale: 0.75, defShift: 0.35, defWidth: 0.6, attWidth: 1.2, attShift: 0.5, ySlide: 0.3 },
};

/**
 * Home teammates of a human support with the safer compact spacing. When the AI drives both
 * sides (spectate), both use the preset's style so the match is a fair mirror.
 */
const HUMAN_TEAMMATE_STYLE = 'compact' as const;

const ZERO: Vec = { x: 0, y: 0 };

// ---- Vector helpers ----

const add = (a: Vec, b: Vec): Vec => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: Vec, b: Vec): Vec => ({ x: a.x - b.x, y: a.y - b.y });
const scale = (a: Vec, k: number): Vec => ({ x: a.x * k, y: a.y * k });
// Only exactly specified arithmetic below (IEEE + - * / and Math.sqrt): hypot, trig and pow are
// engine-approximated and could desync clients that run the AI in lockstep.
const len = (v: Vec): number => Math.sqrt(v.x * v.x + v.y * v.y);
const dist = (a: Vec, b: Vec): number => len(sub(a, b));
const unit = (v: Vec): Vec => {
  const l = len(v);
  return l === 0 ? { x: 0, y: 0 } : { x: v.x / l, y: v.y / l };
};
/** sin and cos by Taylor series for the small aim-error angles used here (|rad| <= 1, error < 3e-9). */
const rotate = (v: Vec, angle: number): Vec => {
  const t = Math.min(1, Math.max(-1, angle));
  const t2 = t * t;
  const s = t * (1 - (t2 / 6) * (1 - (t2 / 20) * (1 - (t2 / 42) * (1 - t2 / 72))));
  const c = 1 - (t2 / 2) * (1 - (t2 / 12) * (1 - (t2 / 30) * (1 - t2 / 56)));
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
};
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const inCourt = (p: Vec): Vec => ({
  x: clamp(p.x, BOARD_MARGIN, COURT.width - BOARD_MARGIN),
  y: clamp(p.y, BOARD_MARGIN, COURT.height - BOARD_MARGIN),
});

/** Full-effort unit step toward target, or zero when already there. */
const steer = (from: Vec, to: Vec): Vec => (dist(from, to) <= ARRIVE_RADIUS ? { ...ZERO } : unit(sub(to, from)));

/** Step toward a positional target, easing off near it. Length 0..1. */
const arrive = (from: Vec, to: Vec): Vec => {
  const d = dist(from, to);
  if (d <= ARRIVE_RADIUS) return { ...ZERO };
  return scale(unit(sub(to, from)), Math.min(1, d / SLOW_RADIUS));
};

// ---- Team geometry ----

const other = (team: Team): Team => (team === 'home' ? 'away' : 'home');
/** +1 when attacking toward larger x. */
const attackSign = (team: Team): number => (team === 'home' ? 1 : -1);
const ownGoalX = (team: Team): number => GOAL_LINE_X[other(team)];
const oppGoalX = (team: Team): number => GOAL_LINE_X[team];
/** Distance from a team's own goal line, measured upfield. */
const depthOf = (team: Team, x: number): number => Math.abs(x - ownGoalX(team));
const xAtDepth = (team: Team, depth: number): number => ownGoalX(team) + attackSign(team) * depth;
/** Is `p` ahead of `from` in `team`'s attacking direction? */
const ahead = (team: Team, from: Vec, p: Vec): boolean => (p.x - from.x) * attackSign(team) > 0;

/** Nearest by distance, then lowest ID. */
const nearest = (list: readonly AthleteView[], to: Vec): AthleteView | null => {
  let best: AthleteView | null = null;
  let bestD = Infinity;
  for (const a of list) {
    const d = dist(a.position, to);
    if (d < bestD || (d === bestD && best !== null && a.id < best.id)) {
      best = a;
      bestD = d;
    }
  }
  return best;
};

// ---- Context ----

type Ctx = {
  s: MatchSnapshot;
  byId: ReadonlyMap<number, AthleteView>;
  carrier: AthleteView | null;
  /** Team treated as in possession: the carrier's, else the intended receiver's. */
  possession: Team | null;
  profiles: Record<Team, AiProfile>;
  /** Human-controlled athlete ids (none when the AI drives everyone). */
  humanIds: ReadonlySet<number>;
  /** Teams that have a human on them. */
  humanTeams: ReadonlySet<Team>;
  /** Tactical style per team (`standard` unless the caller asks otherwise). */
  styles: Record<Team, AiStyle>;
  /** Attacking-style hole and phase per team; null for standard teams (never computed). */
  holes: Record<Team, Hole | null>;
  phases: Record<Team, AttackPhase | null>;
};

/**
 * Side-relative noise key: the athlete's home-side ID (home i and away i+5 share slot i), so a
 * mirrored match draws mirrored randomness and neither side gets systematically different luck.
 */
const slotOf = (a: AthleteView): number => (a.team === 'home' ? a.id : mirrorId(a.id));

/** Per-athlete decision clock derived from the profile and seeded noise. */
type Mind = {
  p: AiProfile;
  /** True on the tick this athlete re-plans (once per reaction window). */
  decides: boolean;
  /** Reaction-window index; the key for per-decision noise. */
  window: number;
  /** Ticks perception lags behind reality. */
  lag: number;
};

const mindOf = (ctx: Ctx, a: AthleteView): Mind => {
  const p = ctx.profiles[a.team];
  const r = Math.max(1, Math.round(p.reactionTicks));
  const offset = Math.floor(noise(ctx.s.seed, slotOf(a), CH.phase) * r);
  const t = ctx.s.tick + offset;
  return { p, decides: t % r === 0, window: Math.floor(t / r), lag: p.reactionTicks * PERCEPTION_LAG };
};

/** Per-decision draw in [0, 1). */
const roll = (ctx: Ctx, a: AthleteView, m: Mind, channel: number): number =>
  noise(ctx.s.seed, slotOf(a), m.window, channel);

/**
 * Aim error in radians for this tick. Signed by attack direction so a draw scatters home and
 * away aim to mirror-image sides (rotation flips handedness under a left-right mirror).
 */
const aimError = (ctx: Ctx, a: AthleteView, maxRad: number): number =>
  signedNoise(ctx.s.seed, slotOf(a), ctx.s.tick, CH.aim) * maxRad * attackSign(a.team);

/** Check requests come once per cadence window, at a seeded per-athlete phase. */
const checkReady = (ctx: Ctx, a: AthleteView, m: Mind): boolean => {
  const cadence = Math.max(1, Math.round(m.p.checkCadenceTicks));
  const phase = Math.floor(noise(ctx.s.seed, slotOf(a), CH.checkPhase) * cadence);
  return (ctx.s.tick + phase) % cadence === 0;
};

/** Where an athlete perceives a moving point: slightly in the past for slow reactions. */
const perceive = (pos: Vec, vel: Vec, lag: number): Vec => inCourt(sub(pos, scale(vel, lag)));

const perceivedBall = (ctx: Ctx, m: Mind): Vec => perceive(ctx.s.ball.position, ctx.s.ball.velocity, m.lag);

const spacingFor = (ctx: Ctx, team: Team): Spacing =>
  SPACING[ctx.humanTeams.has(team) ? HUMAN_TEAMMATE_STYLE : ctx.s.preset.awayStyle];

const fieldOf = (s: MatchSnapshot, team: Team): AthleteView[] =>
  s.athletes.filter((a) => a.team === team && a.role === 'field');

const opponentsOf = (s: MatchSnapshot, team: Team): AthleteView[] => s.athletes.filter((a) => a.team !== team);

/** Distance factor after n ticks of friction: sum of BALL_FRICTION^k for k < n, built by multiplication. */
const FRICTION_TRAVEL: readonly number[] = (() => {
  const out: number[] = [];
  let power = 1;
  let sum = 0;
  for (let n = 0; n <= MAX_LEAD_TICKS; n += 1) {
    out.push(sum);
    sum += power;
    power *= BALL_FRICTION;
  }
  return out;
})();

/** Ball position after `n` ticks of friction, folded back off the boards with restitution. */
const rollBall = (p: Vec, v: Vec, n: number): Vec => {
  const travel = FRICTION_TRAVEL[n] ?? 0;
  // Fold the straight-line travel back off the boards, keeping only boardRestitution of the
  // overshoot per bounce, as the simulation does.
  const fold = (x0: number, d: number, max: number): number => {
    let x = x0 + d;
    for (let i = 0; i < 8 && (x < 0 || x > max); i += 1) {
      x = x > max ? max - (x - max) * TUNING.boardRestitution : -x * TUNING.boardRestitution;
    }
    return clamp(x, 0, max);
  };
  return { x: fold(p.x, v.x * travel, COURT.width), y: fold(p.y, v.y * travel, COURT.height) };
};

/**
 * Where a chaser should run to meet the ball as perceived: the first point on its rolling,
 * slowing path that the chaser can reach in time, or where it stops.
 */
const chasePoint = (ctx: Ctx, from: Vec, m: Mind): Vec => {
  const position = perceivedBall(ctx, m);
  const { velocity } = ctx.s.ball;
  if (len(velocity) < 0.05) return inCourt(position);
  for (let n = 1; n <= MAX_LEAD_TICKS; n += 1) {
    const p = rollBall(position, velocity, n);
    if (dist(from, p) <= ASSUMED_RUN_SPEED * n) return inCourt(p);
  }
  return inCourt(rollBall(position, velocity, MAX_LEAD_TICKS));
};

// ---- Roles ----

type Roles = {
  pursuer: Record<Team, number | null>;
  cover: Record<Team, number | null>;
  /** Central box runner when the ball is wide and deep. */
  runner: Record<Team, number | null>;
};

const eligibleChasers = (ctx: Ctx, team: Team): AthleteView[] => {
  const { s } = ctx;
  const blocked = ctx.carrier === null && s.ball.pickupBlockedTicks > 0 ? s.ball.pickupBlockedId : null;
  return fieldOf(s, team).filter((a) => a.recoveryTicks === 0 && a.id !== blocked && !ctx.humanIds.has(a.id));
};

/**
 * The AI athlete on `team` who goes for the ball. The human never counts, so home AI still
 * presses and covers when the human is nearest (support chaser). Attacking teams send the
 * intended receiver of a pass; if that is the human, no AI teammate chases.
 */
const pursuerId = (ctx: Ctx, team: Team): number | null => {
  const { s } = ctx;
  if (ctx.carrier?.team === team) return null;
  const receiver = s.ball.intendedReceiverId === null ? undefined : ctx.byId.get(s.ball.intendedReceiverId);
  if (ctx.carrier === null && receiver?.team === team) {
    return ctx.humanIds.has(receiver.id) || receiver.role !== 'field' ? null : receiver.id;
  }
  return nearest(eligibleChasers(ctx, team), s.ball.position)?.id ?? null;
};

/** A second defender who shadows the opposing carrier goal-side, if aggression allows. */
const coverId = (ctx: Ctx, team: Team, pursuer: number | null): number | null => {
  const carrier = ctx.carrier;
  if (!carrier || carrier.team === team) return null;
  const agg = ctx.profiles[team].pressAggression;
  const candidates = eligibleChasers(ctx, team).filter((a) => a.id !== pursuer);
  const chosen = nearest(candidates, carrier.position);
  if (!chosen || dist(chosen.position, carrier.position) > COVER_JOIN_RADIUS * agg) return null;
  return chosen.id;
};

/** Wide ball in the final third: the most advanced free teammate attacks the central box spot. */
const runnerId = (ctx: Ctx, team: Team): number | null => {
  const c = ctx.carrier;
  if (!c || c.team !== team || ctx.profiles[team].attackVariety < VARIETY_FLOOR) return null;
  if (depthOf(team, c.position.x) < RUNNER_TRIGGER_DEPTH || Math.abs(c.position.y - CENTER.y) <= RUNNER_WIDE) return null;
  const anchor = anchorId(ctx.s, team);
  let best: AthleteView | null = null;
  for (const t of fieldOf(ctx.s, team)) {
    if (t.id === c.id || t.id === anchor || ctx.humanIds.has(t.id) || t.recoveryTicks > 0) continue;
    if (!best || depthOf(team, t.spawn.x) > depthOf(team, best.spawn.x) || (depthOf(team, t.spawn.x) === depthOf(team, best.spawn.x) && t.id < best.id)) best = t;
  }
  return best?.id ?? null;
};

/** The deepest-starting outfielder holds back as the safety; others are runners. */
const anchorId = (s: MatchSnapshot, team: Team): number | null => {
  let best: AthleteView | null = null;
  for (const a of fieldOf(s, team)) {
    const d = depthOf(team, a.spawn.x);
    if (!best || d < depthOf(team, best.spawn.x) || (d === depthOf(team, best.spawn.x) && a.id < best.id)) best = a;
  }
  return best?.id ?? null;
};

/** Zonal slot for an off-ball outfielder. Same rules for both sides; spacing sets the shape. */
const shapeTarget = (ctx: Ctx, a: AthleteView, m: Mind): Vec => {
  const { s } = ctx;
  const team = a.team;
  const sp = spacingFor(ctx, team);
  const ball = perceivedBall(ctx, m);
  const ballDepth = depthOf(team, ball.x);
  const midDepth = COURT.width / 2;
  const spawnDepth = depthOf(team, a.spawn.x);
  const laneOffset = a.spawn.y - CENTER.y;
  const slide = (ball.y - CENTER.y) * sp.ySlide;

  let depth: number;
  let y: number;
  if (ctx.possession === team) {
    depth = spawnDepth + (ballDepth - midDepth) * sp.attShift;
    if (a.id !== anchorId(s, team)) depth = Math.max(depth, ballDepth + RUN_AHEAD_GAP);
    else if (m.p.buildUpIQ >= BUILD_IQ_FLOOR && ballDepth < COVER_MAX_DEPTH) {
      // Cover: the deepest outfielder sits goal-side of an own-third ball, toward the middle.
      return inCourt({ x: xAtDepth(team, Math.max(MIN_FIELD_DEPTH, ballDepth - COVER_BEHIND)), y: lerp(ball.y, CENTER.y, 0.5) });
    }
    depth = clamp(depth, MIN_FIELD_DEPTH, MAX_RUN_DEPTH);
    y = CENTER.y + laneOffset * sp.attWidth + slide;
  } else {
    depth = spawnDepth * sp.defScale + (ballDepth - midDepth) * sp.defShift;
    depth += (m.p.pressAggression - 0.5) * BLOCK_SHIFT;
    depth = Math.max(MIN_FIELD_DEPTH, Math.min(depth, ballDepth - GOAL_SIDE_GAP));
    y = CENTER.y + laneOffset * sp.defWidth + slide;
  }
  return inCourt({ x: xAtDepth(team, depth), y });
};

/** Raw decision before skill scaling. `sprint` marks a moment where sprinting is useful. */
type Plan = { move: Vec; action?: Intent['action']; sprint?: boolean };

const isOpen = (opponents: readonly AthleteView[], p: Vec): boolean => {
  const marker = nearest(opponents, p);
  return !marker || dist(marker.position, p) >= OPEN_RADIUS;
};

/** Distance from p to the segment a-b. */
const segmentDist = (p: Vec, a: Vec, b: Vec): number => {
  const ab = sub(b, a);
  const t = clamp(((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / Math.max(1e-9, ab.x * ab.x + ab.y * ab.y), 0, 1);
  return dist(p, add(a, scale(ab, t)));
};

/** Open outfield teammates in passing range with a clear lane. */
const passOptions = (ctx: Ctx, from: AthleteView, opponents: readonly AthleteView[]): AthleteView[] =>
  fieldOf(ctx.s, from.team).filter((t) => {
    if (t.id === from.id || t.recoveryTicks > 0) return false;
    const d = dist(t.position, from.position);
    if (d < MIN_PASS_DISTANCE || d > MAX_PASS_DISTANCE || !isOpen(opponents, t.position)) return false;
    return opponents.every((o) => segmentDist(o.position, from.position, t.position) > PASS_LANE_RADIUS);
  });

/** Arrival gate for a profile: loose at low buildUpIQ, BUILD_GAP_STRICT at 1. */
const buildGate = (p: AiProfile): number =>
  lerp(BUILD_GAP_LOOSE, BUILD_GAP_STRICT, clamp((p.buildUpIQ - 0.2) / 0.8, 0, 1));

/**
 * Projected clear space at the receiver when a pass arrives: the nearest opponent outfielder
 * after sprinting for the ball's flight time. Negative means someone gets there first.
 */
const arrivalGap = (from: Vec, to: Vec, opponents: readonly AthleteView[]): number => {
  const flight = dist(from, to) / TUNING.passSpeed;
  let gap = Infinity;
  for (const o of opponents) if (o.role === 'field') gap = Math.min(gap, dist(o.position, to) - CLOSE_SPEED * flight);
  return gap;
};

/** No opponent can step into the ball's path before the ball passes that point. */
const laneSafe = (from: Vec, to: Vec, opponents: readonly AthleteView[]): boolean => {
  const d = dist(from, to);
  const flight = d / TUNING.passSpeed;
  const ab = sub(to, from);
  return opponents.every((o) => {
    const u = clamp(((o.position.x - from.x) * ab.x + (o.position.y - from.y) * ab.y) / Math.max(1e-9, d * d), 0, 1);
    const reach = o.role === 'keeper' ? TUNING.keeperInterceptRadius : TUNING.interceptRadius;
    return segmentDist(o.position, from, to) - reach > PRESS_SPEED * u * flight;
  });
};

type BuildOption = { t: AthleteView; gap: number; score: number };

/**
 * Own-half pass options that clear the arrival gate, best first: more projected space, then
 * progress, then width in the own third (central receivers there are penalized).
 */
const buildOptions = (ctx: Ctx, from: AthleteView, opponents: readonly AthleteView[], gate: number): BuildOption[] => {
  const team = from.team;
  const out: BuildOption[] = [];
  for (const t of fieldOf(ctx.s, team)) {
    if (t.id === from.id || t.recoveryTicks > 0) continue;
    const d = dist(t.position, from.position);
    if (d < MIN_PASS_DISTANCE || d > MAX_PASS_DISTANCE) continue;
    const gap = arrivalGap(from.position, t.position, opponents);
    if (gap < gate || !laneSafe(from.position, t.position, opponents)) continue;
    const gain = depthOf(team, t.position.x) - depthOf(team, from.position.x);
    const width = Math.abs(t.position.y - CENTER.y);
    const ownThird = depthOf(team, t.position.x) < 320;
    const shape = ownThird ? (width > BUILD_WIDE ? 30 : width < BUILD_CENTRAL ? -30 : 0) : 0;
    if (gain < -BACK_PASS_ALLOWANCE) continue;
    out.push({ t, gap, score: BUILD_GAP_WEIGHT * Math.min(gap, BUILD_GAP_CAP) + BUILD_GAIN_WEIGHT * gain + shape });
  }
  return out.sort((x, y) => y.score - x.score || x.t.id - y.t.id);
};

/** Clear wide and long: upfield, at the board on the side away from the nearest opponent. */
const clearPlan = (ctx: Ctx, a: AthleteView, m: Mind, threat: AthleteView | null, extraErr: number): Plan => {
  const team = a.team;
  // Away from the threat; level with it, take the side with more room (mirror-safe: y only).
  const up = threat ? threat.position.y > a.position.y || (threat.position.y === a.position.y && a.position.y < CENTER.y) : a.position.y < CENTER.y;
  const target = {
    x: xAtDepth(team, Math.min(COURT.width - 60, depthOf(team, a.position.x) + CLEAR_LONG)),
    y: up ? CLEAR_BOARD_MARGIN : COURT.height - CLEAR_BOARD_MARGIN,
  };
  return { move: rotate(unit(sub(target, a.position)), aimError(ctx, a, m.p.aimErrorRad + extraErr)), action: 'shootOrCheck' };
};

const passPlan = (ctx: Ctx, a: AthleteView, m: Mind, target: AthleteView): Plan => ({
  move: rotate(unit(sub(target.position, a.position)), aimError(ctx, a, m.p.aimErrorRad)),
  action: 'pass',
});

/** Nearest opponent outfielder within `radius` of `a` that is moving closer, if any. */
const closingPresser = (a: AthleteView, outfield: readonly AthleteView[], radius: number): AthleteView | null => {
  const c = nearest(outfield, a.position);
  if (!c || dist(c.position, a.position) > radius) return null;
  return dist(add(c.position, c.velocity), a.position) < dist(c.position, a.position) ? c : null;
};

type LaneName = keyof typeof LANE_Y;

/**
 * Attack lane for this carrier and ~1.7 s window: weighted by attackVariety (wings gain weight)
 * and by how crowded the corridor ahead is, sampled with slot-keyed noise.
 */
const pickLane = (ctx: Ctx, a: AthleteView, m: Mind, outfield: readonly AthleteView[]): LaneName => {
  const team = a.team;
  const aheadOpp = outfield.filter((o) => ahead(team, a.position, o.position));
  const w = (lane: LaneName): number => {
    const base = lane === 'center' ? LANE_CENTER_WEIGHT : LANE_WING_BASE + LANE_WING_GAIN * m.p.attackVariety;
    const crowd = aheadOpp.filter((o) => Math.abs(o.position.y - LANE_Y[lane]) < LANE_CROWD_WIDTH).length;
    // A carrier already out wide keeps its wing: stickiness grows with attackVariety.
    const side = Math.sign(a.position.y - CENTER.y);
    const sticky = Math.abs(a.position.y - CENTER.y) > LANE_STICKY_WIDE && lane !== 'center' && Math.sign(LANE_Y[lane] - CENTER.y) === side
      ? 1 + LANE_STICKY_GAIN * m.p.attackVariety
      : 1;
    return (base * sticky) / (1 + LANE_CROWD_PENALTY * crowd);
  };
  const ws: [LaneName, number][] = [['top', w('top')], ['center', w('center')], ['bottom', w('bottom')]];
  const total = ws.reduce((n, [, x]) => n + x, 0);
  let r = noise(ctx.s.seed, slotOf(a), Math.floor(ctx.s.tick / LANE_WINDOW_TICKS), CH.lane) * total;
  for (const [lane, x] of ws) {
    if (r < x) return lane;
    r -= x;
  }
  return 'center';
};

/** More teammates level with or ahead of the ball than opponents goal-side of it: break directly. */
const hasNumbers = (ctx: Ctx, a: AthleteView, outfield: readonly AthleteView[]): boolean => {
  const team = a.team;
  const mine = depthOf(team, a.position.x);
  const attackers = fieldOf(ctx.s, team).filter((t) => t.id !== a.id && depthOf(team, t.position.x) >= mine - 20).length + 1;
  const defenders = outfield.filter((o) => depthOf(team, o.position.x) > mine).length;
  if (attackers > defenders) return true;
  // Level numbers: break directly about half the time, decided once per lane window (stable, seeded).
  return attackers === defenders && noise(ctx.s.seed, slotOf(a), Math.floor(ctx.s.tick / LANE_WINDOW_TICKS), CH.numbers) < EVEN_BREAK_RATE;
};

const carrierPlan = (ctx: Ctx, a: AthleteView, m: Mind): Plan => {
  const { s } = ctx;
  const team = a.team;
  const goalX = oppGoalX(team);
  const goal = { x: goalX, y: CENTER.y };
  const opponents = opponentsOf(s, team);
  const goalDist = dist(a.position, goal);
  const inRange = goalDist <= m.p.shotRange && Math.abs(a.position.x - goalX) >= MIN_SHOT_DEPTH;
  const outfield = opponents.filter((o) => o.role === 'field');
  const presser = nearest(outfield.filter((o) => ahead(team, a.position, o.position)), a.position);
  const presserDist = presser ? dist(presser.position, a.position) : Infinity;
  const closest = nearest(outfield, a.position);
  const pressured = closest !== null && dist(closest.position, a.position) <= PRESSURE_RADIUS;

  const smart = m.p.buildUpIQ >= BUILD_IQ_FLOOR;
  const variety = m.p.attackVariety >= VARIETY_FLOOR;
  const myDepth = depthOf(team, a.position.x);
  const wideAmount = Math.abs(a.position.y - CENTER.y);

  // Shoot from close, or from anywhere in range once a defender closes in. shotRange is the
  // longest shot a level will try. Aim inside the post away from the opposing keeper.
  if (inRange && m.decides && (goalDist <= CLOSE_SHOT_RANGE || presserDist <= SHOT_THREAT_RADIUS)) {
    const keeper = opponents.find((o) => o.role === 'keeper');
    const keeperY = keeper?.position.y ?? CENTER.y;
    const keeperVy = keeper?.velocity.y ?? 0;
    let low = keeperY < CENTER.y || (keeperY === CENTER.y && a.position.y < CENTER.y);
    if (variety && m.p.attackVariety >= KEEPER_READ_VARIETY && Math.abs(keeperVy) > KEEPER_READ_SPEED) {
      // Shoot to the side the keeper is moving away from.
      low = keeperVy < 0;
    } else if (variety && Math.abs(keeperY - CENTER.y) <= 10 && roll(ctx, a, m, CH.shotSide) < m.p.attackVariety) {
      // Keeper set in the middle: pick a post.
      low = roll(ctx, a, m, CH.shotSide + 100) < 0.5;
    }
    const aim = { x: goalX, y: low ? GOAL_BOTTOM - AIM_INSET : GOAL_TOP + AIM_INSET };
    return { move: rotate(unit(sub(aim, a.position)), aimError(ctx, a, m.p.aimErrorRad)), action: 'shootOrCheck' };
  }

  // First touch under pressure in the own half: while the grace window protects the receiver,
  // move the ball on to a teammate who will still be clear when the pass arrives. Otherwise
  // play on as normal (an outfield clearance from the own box just hands the ball over).
  if (
    m.p.buildUpIQ >= BUILD_IQ_FLOOR &&
    depthOf(team, a.position.x) < COURT.width / 2 &&
    a.graceTicks > 0 &&
    closest &&
    dist(closest.position, a.position) <= FIRST_TIME_RADIUS &&
    m.decides &&
    roll(ctx, a, m, CH.firstTime) < m.p.buildUpIQ
  ) {
    const option = buildOptions(ctx, a, opponents, buildGate(m.p))[0];
    if (option) return passPlan(ctx, a, m, option.t);
  }

  // Time-to-check alarm: in the own half, a presser inside 100 and closing means a check is
  // coming; pass to a teammate who will be clear on arrival (laterally or back if need be) now,
  // instead of waiting for the 55-unit pressure trigger.
  if (smart && myDepth < 480 && m.decides) {
    const threat = closingPresser(a, outfield, ALARM_RADIUS);
    if (threat) {
      const option = buildOptions(ctx, a, opponents, buildGate(m.p) * ALARM_GATE_FACTOR)[0];
      if (option && roll(ctx, a, m, CH.alarm) < m.p.buildUpIQ) return passPlan(ctx, a, m, option.t);
    }
  }

  // Wide outlet: an unpressured carrier sends the ball out to a wide, advanced teammate by pass
  // (fast) rather than dribbling to the wing (slow), scaled by attackVariety.
  if (variety && !pressured && !inRange && m.decides && myDepth < 700) {
    const wide = passOptions(ctx, a, opponents)
      .filter((t) => Math.abs(t.position.y - CENTER.y) > WIDE_RECEIVER && depthOf(team, t.position.x) - myDepth >= WIDE_MIN_GAIN)
      .filter((t) => arrivalGap(a.position, t.position, opponents) >= WIDE_GAP)
      .sort((t, u) => depthOf(team, u.position.x) - depthOf(team, t.position.x) || t.id - u.id)[0];
    if (wide && roll(ctx, a, m, CH.wide) < WIDE_RATE * m.p.attackVariety) return passPlan(ctx, a, m, wide);
  }

  if (m.decides) {
    const gain = (t: AthleteView) => depthOf(team, t.position.x) - depthOf(team, a.position.x);
    const minGain = pressured ? -BACK_PASS_ALLOWANCE : PROACTIVE_PASS_GAIN;
    const best = passOptions(ctx, a, opponents)
      .filter((t) => gain(t) >= minGain)
      .sort((t, u) => gain(u) - gain(t) || t.id - u.id)[0];
    if (best) {
      // Pass out of pressure by willingness; unpressured, hit a more advanced runner now and then.
      if (pressured && roll(ctx, a, m, CH.pass) < m.p.passWillingness) return passPlan(ctx, a, m, best);
      if (!pressured && !inRange && roll(ctx, a, m, CH.proactive) < m.p.passWillingness * PROACTIVE_PASS_FACTOR) {
        return passPlan(ctx, a, m, best);
      }
    }
  }

  // Dribble at goal, sidestepping the nearest opponent ahead and staying off the boards. With
  // attackVariety, a team without the numbers builds through a lane (wing or diagonal) and cuts
  // inside in the final third; a team with the numbers breaks directly.
  let dir = unit(sub(goal, a.position));
  if (variety && !hasNumbers(ctx, a, outfield)) {
    if (myDepth < LANE_TURN_DEPTH) {
      const laneY = LANE_Y[pickLane(ctx, a, m, outfield)];
      dir = unit(sub({ x: xAtDepth(team, myDepth + LANE_LOOKAHEAD), y: laneY }, a.position));
    } else if (wideAmount > CUT_INSIDE_WIDE) {
      // Wide in the final third: cut inside toward a central shooting spot.
      const spot = { x: xAtDepth(team, Math.min(COURT.width - 70, myDepth + 60)), y: CENTER.y + Math.sign(a.position.y - CENTER.y) * 50 };
      dir = unit(sub(spot, a.position));
    }
  }
  const d = presserDist;
  if (presser && d < AVOID_RADIUS) {
    let side = presser.position.y > a.position.y ? -1 : 1;
    if (a.position.y < BOARD_MARGIN * 3) side = 1;
    if (a.position.y > COURT.height - BOARD_MARGIN * 3) side = -1;
    const weight = ((AVOID_RADIUS - d) / AVOID_RADIUS) * 1.2;
    dir = unit({ x: dir.x, y: dir.y + side * weight });
  }
  return { move: dir, sprint: d > BREAK_CLEAR_RADIUS };
};

type KeeperOutlet = { t: AthleteView; gap: number };

/**
 * Outfield teammates a keeper can pass to, best first. Below the build-up IQ floor the plain
 * rules apply (open by distance with a clear lane, nearest first); at and above it a receiver
 * must also be clear on arrival (the level's gate) with a lane no opponent can step into, and the
 * order prefers a clear receiver but punishes a long pass.
 */
const keeperOutlets = (ctx: Ctx, k: AthleteView, m: Mind, opponents: readonly AthleteView[]): KeeperOutlet[] => {
  const team = k.team;
  const near = (t: AthleteView): boolean => depthOf(team, t.position.x) <= KEEPER_OUTLET_DEPTH;
  if (m.p.buildUpIQ < BUILD_IQ_FLOOR) {
    return passOptions(ctx, k, opponents)
      .filter(near)
      .sort((t, u) => dist(t.position, k.position) - dist(u.position, k.position) || t.id - u.id)
      .map((t) => ({ t, gap: arrivalGap(k.position, t.position, opponents) }));
  }
  const rank = (o: BuildOption): number => Math.min(o.gap, KEEPER_GAP_CAP) - KEEPER_DISTANCE_WEIGHT * dist(o.t.position, k.position);
  return buildOptions(ctx, k, opponents, buildGate(m.p))
    .filter((o) => near(o.t))
    .sort((x, y) => rank(y) - rank(x) || x.t.id - y.t.id)
    .map((o) => ({ t: o.t, gap: o.gap }));
};

/**
 * Clear upfield to the board on the side with more room: the side whose line from the keeper keeps
 * farther from every opposing outfielder. Sides that are about equally open take the side away
 * from the nearest opponent.
 */
const keeperClearPlan = (ctx: Ctx, k: AthleteView, m: Mind, field: readonly AthleteView[], extraErr: number): Plan => {
  const team = k.team;
  const x = xAtDepth(team, Math.min(COURT.width - 60, depthOf(team, k.position.x) + CLEAR_LONG));
  const top = { x, y: CLEAR_BOARD_MARGIN };
  const bottom = { x, y: COURT.height - CLEAR_BOARD_MARGIN };
  const room = (to: Vec): number => field.reduce((r, o) => Math.min(r, segmentDist(o.position, k.position, to)), Infinity);
  const roomTop = room(top);
  const roomBottom = room(bottom);
  if (Math.abs(roomTop - roomBottom) <= KEEPER_CLEAR_SIDE_MARGIN) return clearPlan(ctx, k, m, nearest(field, k.position), extraErr);
  const target = roomTop > roomBottom ? top : bottom;
  return { move: rotate(unit(sub(target, k.position)), aimError(ctx, k, m.p.aimErrorRad + extraErr)), action: 'shootOrCheck' };
};

/**
 * A keeper with the ball, at every level. Pass to a close, open teammate; clear upfield when
 * swarmed or when nobody is open; wait for an outlet only briefly (KEEPER_PATIENCE_*) and never on
 * a team with a human seat. Level differences: the decision cadence (reactionTicks), whether the
 * best outlet is picked (keeperSkill), the arrival gate (buildUpIQ) and aim error.
 */
const keeperRelease = (ctx: Ctx, k: AthleteView, m: Mind, opponents: readonly AthleteView[]): Plan => {
  const field = opponents.filter((o) => o.role === 'field');
  const closest = nearest(field, k.position);
  const swarmed =
    (closest !== null && dist(closest.position, k.position) < KEEPER_SWARM_RADIUS) ||
    field.filter((o) => dist(o.position, k.position) < KEEPER_SWARM_CROWD_RADIUS).length >= 2;
  const outlets = keeperOutlets(ctx, k, m, opponents).filter(
    (o) => !swarmed || (o.gap >= KEEPER_SWARM_PASS_GAP && laneSafe(k.position, o.t.position, opponents)),
  );
  const skill = m.p.keeperSkill;
  if (outlets.length > 0) {
    // A better keeper takes the best outlet; a weaker one sometimes takes the poorest that is still open.
    const pick = roll(ctx, k, m, CH.pass) < skill ? outlets[0]! : outlets[outlets.length - 1]!;
    return passPlan(ctx, k, m, pick.t);
  }
  const patient = !swarmed && !ctx.humanTeams.has(k.team) && ctx.s.tick % KEEPER_PATIENCE_PERIOD < KEEPER_PATIENCE_WINDOW;
  if (patient) return { move: { ...ZERO } };
  return keeperClearPlan(ctx, k, m, field, (1 - skill) * CLEARANCE_ERROR);
};

const keeperPlan = (ctx: Ctx, k: AthleteView, m: Mind): Plan => {
  const { s } = ctx;
  const team = k.team;
  const skill = m.p.keeperSkill;
  const goalX = ownGoalX(team);

  if (ctx.carrier?.id === k.id) {
    if (!m.decides) return { move: { ...ZERO } };
    const opponents = opponentsOf(s, team);
    return keeperRelease(ctx, k, m, opponents);
  }

  const ball = perceivedBall(ctx, m);
  const ballDepth = depthOf(team, ball.x);
  const carrier = ctx.carrier;
  if (carrier && carrier.team !== team && ballDepth <= KEEPER_RUSH_DEPTH) {
    if (dist(carrier.position, k.position) <= CHECK_TRIGGER_RANGE) {
      const move = steer(k.position, carrier.position);
      return carrier.graceTicks === 0 && checkReady(ctx, k, m) ? { move, action: 'shootOrCheck' } : { move };
    }
  }

  const blocked = s.ball.pickupBlockedTicks > 0 && s.ball.pickupBlockedId === k.id;
  const receiver = s.ball.intendedReceiverId === null ? undefined : ctx.byId.get(s.ball.intendedReceiverId);
  const teammatesBall = receiver?.team === team && receiver.id !== k.id;
  const rushRadius = KEEPER_RUSH_RADIUS * (0.5 + 0.5 * skill);
  if (!carrier && !blocked && !teammatesBall && ballDepth <= KEEPER_RUSH_DEPTH && dist(ball, k.position) <= rushRadius) {
    return { move: steer(k.position, chasePoint(ctx, k.position, m)) };
  }

  // Patrol on the line from goal center to the ball, which splits the shooting angle, and
  // step off the line to narrow it when the ball is within range. Lower skill misjudges the
  // line; a skilled keeper reads a shot's line instead of the ball's height.
  const lineDepth = KEEPER_LINE + (ballDepth <= KEEPER_ADVANCE_RANGE ? skill * KEEPER_ADVANCE : 0);
  let y = CENTER.y + (ball.y - CENTER.y) * Math.min(1, lineDepth / Math.max(1, ballDepth));
  y += signedNoise(s.seed, slotOf(k), m.window, CH.keeper) * (1 - skill) * KEEPER_MISREAD;
  const v = s.ball.velocity;
  if (!carrier && v.x * attackSign(team) < -KEEPER_SHOT_READ_SPEED) {
    const crossY = ball.y + (v.y * (goalX - ball.x)) / v.x;
    y = lerp(y, crossY, skill);
  }
  y = clamp(y, GOAL_TOP + KEEPER_POST_INSET, GOAL_BOTTOM - KEEPER_POST_INSET);
  return { move: arrive(k.position, { x: goalX + attackSign(team) * lineDepth, y }) };
};

/** Close on the opposing carrier and check it when in reach and the cadence allows. */
const pressPlan = (
  ctx: Ctx,
  a: AthleteView,
  m: Mind,
  seenCarrier: Vec,
  target: Vec,
  protectedCarrier: boolean,
  contact = false,
): Plan => {
  // The pursuer keeps steering straight at the carrier right up to contact. The usual arrival
  // dead zone would let it stop on top of a standing carrier and coast past it facing the wrong
  // way, and a check only lands inside the 60-degree cone ahead of the checker.
  const move = contact ? (dist(a.position, target) > CONTACT_EPS ? unit(sub(target, a.position)) : { ...ZERO }) : steer(a.position, target);
  // Reach is judged on where the athlete perceives the carrier, so slow reactions whiff.
  const inReach = dist(a.position, seenCarrier) <= CHECK_TRIGGER_RANGE;
  // A carrier in its grace window cannot be checked: close and wait instead of spending the request.
  return inReach && !protectedCarrier && checkReady(ctx, a, m) ? { move, action: 'shootOrCheck', sprint: true } : { move, sprint: true };
};

// ===========================================================================================
// Attacking style ("attacking monster"). Only reached when a team's style is 'attacking'; the
// standard AI above never calls any of this. See docs/ai-styles.md for how each football idea
// maps to this sport (5 a side, boards that rebound the ball, checks, sprint and stamina).
// ===========================================================================================

/** Tactical floors the attacking style sets on a profile (skill knobs are left alone). */
const ATK_FLOORS = { pressAggression: 0.9, buildUpIQ: 0.8, attackVariety: 0.8, passWillingness: 0.85 } as const;
/** Touchline hugging positions for wingers. */
const WING_TOP = 72;
const WING_BOTTOM = 468;
/** Winger and support geometry (units). */
const WING_LEAD = 80;
const TRIANGLE_DEPTH_BACK = 15;
const TRIANGLE_INWARD = 85;
const OVERLAP_LEAD = 120;
const OUTLET_BEHIND = 90;
const STRIKER_LEAD = 110;
const STRIKER_FAR_SIDE = 50;
const FAR_POST_DEPTH_ATK = 860;
const FAR_POST_OFFSET_ATK = 105;
const CUTBACK_DEPTH_ATK = 740;
const SECOND_WAVE_DEPTH = 650;
/** The carrier counts as pressed when an opposing outfielder is this close. */
const ATK_PRESSED = 70;
/** Passing: arrival gate fraction (0: the style takes any open man the ball can reach), minimum scores, rates. */
const ATK_GATE_FACTOR = 0.0;
const ATK_MIN_SCORE = 1.8;
const ATK_MIN_SCORE_PRESSED = 0.6;
/** A counter's first pass must gain at least this much depth. */
const ATK_COUNTER_GAIN = 70;
/** A presser this far behind the carrier is chasing it: break forward instead of dropping back. */
const ATK_CHASED_BEHIND = 15;
/** A pass counts as progress when it gains at least this much depth. */
const ATK_FORWARD_GAIN = 15;
/** A defender this close ahead means the way forward is nearly closed: recycling is allowed. */
const ATK_BLOCKED = 105;
const ATK_PASS_BASE = 0.55;
const ATK_PASS_GAIN = 0.4;
const ATK_ONE_TOUCH_RATE = 0.9;
/** Shooting: close range and threat radius, wider while swarming. */
const ATK_CLOSE_SHOT = 210;
const ATK_CLOSE_SHOT_SWARM = 260;
const ATK_THREAT = 110;
/** Counter-press: athletes this close to the opposing carrier join the press. */
const COUNTER_PRESS_RADIUS = 200;
const COUNTER_PRESS_GAP = 40;
/** Defending posture: the block sits this much higher than the standard shape. */
const HIGH_LINE_PUSH = 60;
/** Dribbling: look-ahead along the flank and the final-third turn-in depth. */
const ATK_LOOKAHEAD = 190;
const ATK_TURN_DEPTH = 640;
/** Drop-back: how strongly a pressed carrier with no pass pulls toward its own goal. */
const DROP_BACK_PULL = 0.6;

/** Tactical profile for a team: the style's floors over the difficulty's skill knobs. */
const withStyle = (p: AiProfile, style: AiStyle): AiProfile =>
  style === 'attacking'
    ? {
        ...p,
        pressAggression: Math.max(p.pressAggression, ATK_FLOORS.pressAggression),
        buildUpIQ: Math.max(p.buildUpIQ, ATK_FLOORS.buildUpIQ),
        attackVariety: Math.max(p.attackVariety, ATK_FLOORS.attackVariety),
        passWillingness: Math.max(p.passWillingness, ATK_FLOORS.passWillingness),
      }
    : p;

const wingY = (side: number): number => (side < 0 ? WING_TOP : WING_BOTTOM);
/** -1 top, +1 bottom; central balls take a seeded side per window so the flank varies. */
const flankSide = (ctx: Ctx, a: AthleteView, y: number): number => {
  if (Math.abs(y - CENTER.y) > 40) return y < CENTER.y ? -1 : 1;
  return noise(ctx.s.seed, slotOf(a), Math.floor(ctx.s.tick / LANE_WINDOW_TICKS), CH.atkWing) < 0.5 ? -1 : 1;
};

type AtkOption = { t: AthleteView; score: number; gain: number };

/**
 * Scored pass candidates for the attacking style, best first. A candidate must clear a (slightly
 * looser) arrival gate and have a clear lane; the score favors short wide passes into triangles,
 * progress, line-breaking, the hole, and a safe outlet behind a pressed carrier.
 */
const attackingOptions = (ctx: Ctx, a: AthleteView, m: Mind, phase: AttackPhase, hole: Hole, pressed: boolean): AtkOption[] => {
  const team = a.team;
  const opponents = opponentsOf(ctx.s, team);
  const defenders = opponents.filter((o) => o.role === 'field');
  const mates = fieldOf(ctx.s, team);
  const myDepth = depthOf(team, a.position.x);
  const gate = buildGate(m.p) * ATK_GATE_FACTOR;
  const out: AtkOption[] = [];
  for (const t of mates) {
    if (t.id === a.id || t.recoveryTicks > 0) continue;
    const d = dist(t.position, a.position);
    if (d < MIN_PASS_DISTANCE || d > MAX_PASS_DISTANCE) continue;
    const tDepth = depthOf(team, t.position.x);
    const gain = tDepth - myDepth;
    if (gain < -BACK_PASS_ALLOWANCE - 70) continue;
    if (arrivalGap(a.position, t.position, opponents) < gate || !laneSafe(a.position, t.position, opponents)) continue;
    const triangle = mates.some((u) => u.id !== a.id && u.id !== t.id && dist(u.position, a.position) <= 190 && dist(u.position, t.position) <= 190);
    const breaks = defenders.filter((o) => {
      const od = depthOf(team, o.position.x);
      return od > myDepth && od < tDepth;
    }).length;
    const near = nearest(defenders, t.position);
    out.push({
      t,
      gain,
      score: passScore({
        gain,
        wide: Math.abs(t.position.y - CENTER.y) > 150,
        // Same flank: the passer is central, or both are on the same side of the court.
        sameFlank: Math.abs(a.position.y - CENTER.y) <= 90 || (a.position.y - CENTER.y) * (t.position.y - CENTER.y) > 0,
        lateral: Math.abs(t.position.y - a.position.y),
        distance: d,
        triangle,
        breaks,
        holeProximity: hole.open ? dist(t.position, hole.spot) : Infinity,
        pressure: near ? dist(near.position, t.position) : Infinity,
        safeOutlet: pressed && gain < 0,
        phase,
      }),
    });
  }
  return out.sort((x, y) => y.score - x.score || x.t.id - y.t.id);
};

/** Carrier logic for the attacking style: shoot, one/two-touch, tiki-taka pass, recycle, or run the flank. */
const attackingCarrierPlan = (ctx: Ctx, a: AthleteView, m: Mind): Plan => {
  const { s } = ctx;
  const team = a.team;
  const hole = ctx.holes[team]!;
  const phase = ctx.phases[team]!;
  const opponents = opponentsOf(s, team);
  const defenders = opponents.filter((o) => o.role === 'field');
  const goalX = oppGoalX(team);
  const goal = { x: goalX, y: CENTER.y };
  const myDepth = depthOf(team, a.position.x);
  const closest = nearest(defenders, a.position);
  const closestDist = closest ? dist(closest.position, a.position) : Infinity;
  const pressed = closestDist <= ATK_PRESSED;
  const presser = nearest(defenders.filter((o) => ahead(team, a.position, o.position)), a.position);
  const presserDist = presser ? dist(presser.position, a.position) : Infinity;

  // 1. Shoot: closer in while swarming (accepting the risk), aimed away from the keeper.
  const goalDist = dist(a.position, goal);
  const close = phase === 'swarm' ? ATK_CLOSE_SHOT_SWARM : ATK_CLOSE_SHOT;
  if (m.decides && goalDist <= m.p.shotRange && Math.abs(a.position.x - goalX) >= MIN_SHOT_DEPTH && (goalDist <= close || presserDist <= ATK_THREAT)) {
    const keeper = opponents.find((o) => o.role === 'keeper');
    const keeperY = keeper?.position.y ?? CENTER.y;
    const low = keeperY < CENTER.y || (keeperY === CENTER.y && a.position.y < CENTER.y);
    const aim = { x: goalX, y: low ? GOAL_BOTTOM - AIM_INSET : GOAL_TOP + AIM_INSET };
    return { move: rotate(unit(sub(aim, a.position)), aimError(ctx, a, m.p.aimErrorRad)), action: 'shootOrCheck' };
  }

  // 2. Pass: one/two-touch right after a reception, otherwise by the pass score. The carrier
  //    recycles (back or sideways) when pressed and the forward options are closed.
  if (m.decides) {
    const options = attackingOptions(ctx, a, m, phase, hole, pressed);
    const oneTouch = a.graceTicks > 0 && closestDist <= 110;
    // Forward passes any time; the backward or sideways recycle only when pressed or when the
    // way forward is closed and a defender is nearly on the carrier. Never sit on the ball.
    const blocked = presserDist <= ATK_BLOCKED;
    // On the counter the first pass is vertical: the most advanced open runner, not the prettiest.
    const usable =
      phase === 'counter'
        ? options.filter((o) => o.gain >= ATK_COUNTER_GAIN).sort((x, y) => y.gain - x.gain || x.t.id - y.t.id)
        : options.filter((o) => o.gain >= ATK_FORWARD_GAIN || pressed || blocked);
    const best = usable[0];
    const min = pressed || oneTouch || blocked || phase === 'counter' ? ATK_MIN_SCORE_PRESSED : ATK_MIN_SCORE;
    const rate = oneTouch ? ATK_ONE_TOUCH_RATE : clamp(ATK_PASS_BASE + ATK_PASS_GAIN * m.p.passWillingness, 0, 1);
    if (best && best.score >= min && roll(ctx, a, m, CH.atkPass) < rate) return passPlan(ctx, a, m, best.t);
  }

  // 3. Pressed with no pass: drop back toward the own goal and away from the presser to reset
  //    (never run into the press), keeping off the boards.
  const chased = closest !== null && (closest.position.x - a.position.x) * attackSign(team) < -ATK_CHASED_BEHIND;
  if (pressed && closest && !chased) {
    const away = unit(sub(a.position, closest.position));
    const home = unit({ x: ownGoalX(team) - a.position.x, y: (CENTER.y - a.position.y) * 0.3 });
    let dir = unit({ x: away.x + home.x * DROP_BACK_PULL, y: away.y + home.y * DROP_BACK_PULL });
    if (a.position.y < BOARD_MARGIN * 3 && dir.y < 0) dir = unit({ x: dir.x, y: 0.2 });
    if (a.position.y > COURT.height - BOARD_MARGIN * 3 && dir.y > 0) dir = unit({ x: dir.x, y: -0.2 });
    return { move: dir };
  }

  // 4. Carry: attack the hole when swarming, break at pace on the counter, otherwise work the
  //    flank and turn inside only in the final third.
    if (phase === 'swarm') return { move: unit(sub(hole.spot, a.position)), sprint: true };
  if (phase === 'counter') {
    const side = flankSide(ctx, a, a.position.y);
    const target = { x: xAtDepth(team, myDepth + ATK_LOOKAHEAD), y: lerp(a.position.y, wingY(side), 0.35) };
    return { move: unit(sub(target, a.position)), sprint: true };
  }
  const side = flankSide(ctx, a, a.position.y);
  const target =
    myDepth < ATK_TURN_DEPTH
      ? { x: xAtDepth(team, myDepth + ATK_LOOKAHEAD), y: wingY(side) }
      : { x: xAtDepth(team, BOX_SPOT_DEPTH), y: CENTER.y + side * 60 };
  let dir = unit(sub(target, a.position));
  if (presser && presserDist < AVOID_RADIUS) {
    const away = presser.position.y > a.position.y ? -1 : 1;
    const weight = ((AVOID_RADIUS - presserDist) / AVOID_RADIUS) * 1.2;
    dir = unit({ x: dir.x, y: dir.y + away * weight });
  }
  return { move: dir, sprint: presserDist > BREAK_CLEAR_RADIUS };
};

/**
 * Off-ball movement for the attacking style. Slots (side-relative, mirror-safe): 2 striker,
 * 3 top winger, 4 bottom winger, 5 anchor (the deepest outfielder).
 * - build: wingers hug the touchlines high and wide; the winger on the ball side drops in to form a
 *   triangle with the carrier; the anchor offers a safe outlet behind the ball and overlaps when the
 *   carrier works a flank; the striker holds the far side high.
 * - counter: runners sprint into the vacated space, wingers wide and high, anchor follows.
 * - swarm: striker into the box, the far winger to the far post, the near winger to the cut-back
 *   spot, the anchor as a second wave. The defensive risk left behind is accepted.
 * - defend: athletes near the ball counter-press, the rest hold a higher line.
 */
const attackingOffBall = (ctx: Ctx, a: AthleteView, m: Mind): Plan => {
  const team = a.team;
  const s = ctx.s;
  const phase = ctx.phases[team]!;
  const hole = ctx.holes[team]!;
  const slot = slotOf(a);
  const ball = s.ball.position;
  const bd = depthOf(team, ball.x);

  if (phase === 'defend') {
    const c = ctx.carrier;
    if (c && c.team !== team && dist(a.position, c.position) <= COUNTER_PRESS_RADIUS) {
      const seen = perceive(c.position, c.velocity, m.lag);
      const toGoal = unit(sub({ x: ownGoalX(team), y: CENTER.y }, seen));
      const spot = inCourt(add(seen, scale(toGoal, COUNTER_PRESS_GAP)));
      return { ...pressPlan(ctx, a, m, seen, spot, c.graceTicks > 0), move: arrive(a.position, spot) };
    }
    const base = shapeTarget(ctx, a, m);
    const depth = Math.max(MIN_FIELD_DEPTH, Math.min(depthOf(team, base.x) + HIGH_LINE_PUSH, bd - GOAL_SIDE_GAP));
    return { move: arrive(a.position, inCourt({ x: xAtDepth(team, depth), y: base.y })) };
  }

  const side = flankSide(ctx, a, ball.y);
  const wide = Math.abs(ball.y - CENTER.y) > 150;
  const pressedCarrier = ctx.carrier ? nearest(opponentsOf(s, team).filter((o) => o.role === 'field'), ctx.carrier.position) : null;
  const carrierPressed = !!ctx.carrier && !!pressedCarrier && dist(pressedCarrier.position, ctx.carrier.position) <= ATK_PRESSED;
  const target = (depth: number, y: number): Vec => inCourt({ x: xAtDepth(team, clamp(depth, MIN_FIELD_DEPTH, MAX_RUN_DEPTH + 60)), y });

  if (phase === 'swarm') {
    if (slot === 2) return { move: arrive(a.position, target(BOX_SPOT_DEPTH, hole.spot.y)), sprint: true };
    if (slot === 3 || slot === 4) {
      const wingerSide = slot === 3 ? -1 : 1;
      const central = Math.abs(ball.y - CENTER.y) < 60;
      // The winger on the ball side pulls the ball back to the cut-back spot; the far winger takes the far post.
      if (!central && wingerSide === side) return { move: arrive(a.position, target(CUTBACK_DEPTH_ATK, CENTER.y)), sprint: true };
      const y = CENTER.y + (central ? wingerSide : -side) * FAR_POST_OFFSET_ATK;
      return { move: arrive(a.position, target(FAR_POST_DEPTH_ATK, y)), sprint: true };
    }
    return { move: arrive(a.position, target(SECOND_WAVE_DEPTH, CENTER.y)), sprint: true };
  }

  if (phase === 'counter') {
    if (slot === 3 || slot === 4) return { move: arrive(a.position, target(bd + 160, slot === 3 ? WING_TOP : WING_BOTTOM)), sprint: true };
    if (slot === 2) return { move: arrive(a.position, target(bd + 130, CENTER.y)), sprint: true };
    return { move: arrive(a.position, target(bd - 40, CENTER.y)), sprint: false };
  }

  // build
  if (slot === 3 || slot === 4) {
    const wingerSide = slot === 3 ? -1 : 1;
    if (wide && wingerSide === side) {
      // Triangle: a short angle behind the carrier, toward the middle.
      return { move: arrive(a.position, target(bd - TRIANGLE_DEPTH_BACK, ball.y - side * TRIANGLE_INWARD)) };
    }
    return { move: arrive(a.position, target(bd + WING_LEAD, wingerSide < 0 ? WING_TOP : WING_BOTTOM)) };
  }
  if (slot === 2) {
    // Offer an outlet when the carrier is pressed, otherwise hold the far side high.
    if (carrierPressed) return { move: arrive(a.position, target(bd - 30, CENTER.y)) };
    return { move: arrive(a.position, target(bd + STRIKER_LEAD, CENTER.y - side * STRIKER_FAR_SIDE)) };
  }
  // anchor: overlap the carrier on a flank, else a safe outlet behind the ball.
  if (wide && bd >= 300 && bd <= 700) return { move: arrive(a.position, target(bd + OVERLAP_LEAD, side < 0 ? WING_TOP : WING_BOTTOM)), sprint: true };
  return { move: arrive(a.position, target(bd - OUTLET_BEHIND, lerp(ball.y, CENTER.y, 0.6))) };
};

const fieldPlan = (ctx: Ctx, a: AthleteView, m: Mind, roles: Roles): Plan => {
  const carrier = ctx.carrier;
  if (carrier?.id === a.id) return ctx.styles[a.team] === 'attacking' ? attackingCarrierPlan(ctx, a, m) : carrierPlan(ctx, a, m);

  const seenCarrier = carrier && perceive(carrier.position, carrier.velocity, m.lag);

  if (roles.pursuer[a.team] === a.id) {
    if (carrier && seenCarrier && carrier.team !== a.team) return pressPlan(ctx, a, m, seenCarrier, seenCarrier, carrier.graceTicks > 0, true);
    return { move: steer(a.position, chasePoint(ctx, a.position, m)), sprint: true };
  }

  if (roles.cover[a.team] === a.id && carrier && seenCarrier) {
    const gap = lerp(COVER_GAP_LOOSE, COVER_GAP_TIGHT, m.p.pressAggression);
    const toGoal = unit(sub({ x: ownGoalX(a.team), y: CENTER.y }, seenCarrier));
    const spot = inCourt(add(seenCarrier, scale(toGoal, gap)));
    const plan = pressPlan(ctx, a, m, seenCarrier, spot, carrier.graceTicks > 0);
    return { ...plan, move: arrive(a.position, spot), sprint: false };
  }


  if (ctx.styles[a.team] === 'attacking') return attackingOffBall(ctx, a, m);

  if (roles.runner[a.team] === a.id) {
    return { move: arrive(a.position, inCourt({ x: xAtDepth(a.team, RUNNER_DEPTH), y: CENTER.y })), sprint: true };
  }

  return { move: arrive(a.position, shapeTarget(ctx, a, m)) };
};

/** Apply hesitation, speed scale and sprint use to a raw plan. */
const finish = (ctx: Ctx, a: AthleteView, m: Mind, plan: Plan): Intent => {
  if (roll(ctx, a, m, CH.mistake) < m.p.mistakeRate) return { move: { ...ZERO } };
  const intent: Intent = { move: scale(plan.move, m.p.speedScale) };
  if (plan.action) intent.action = plan.action;
  if (plan.sprint && a.stamina > SPRINT_RESERVE && roll(ctx, a, m, CH.sprint) < m.p.sprintUse) intent.sprint = true;
  return intent;
};

const resolveProfiles = (
  s: MatchSnapshot,
  opts: CpuOptions,
  humanTeams: ReadonlySet<Team>,
  styles: Record<Team, AiStyle>,
): Record<Team, AiProfile> => {
  const level = (team: Team) => DIFFICULTY_PROFILES[humanTeams.has(team) ? TEAMMATE_DIFFICULTY : s.difficulty[team]];
  return {
    home: withStyle(opts.profiles?.home ?? level('home'), styles.home),
    away: withStyle(opts.profiles?.away ?? level('away'), styles.away),
  };
};

/**
 * Intents for every AI-driven athlete: all but the human-controlled ones (`humans`), or all ten
 * with `controlHome`. Empty outside live play.
 */
export function buildCpuIntents(state: Readonly<MatchState>, opts: CpuOptions = {}): ReadonlyMap<number, Intent> {
  const s: MatchSnapshot = state;
  const intents = new Map<number, Intent>();
  if (s.phase !== 'playing') return intents;

  const byId = new Map(s.athletes.map((a) => [a.id, a] as const));
  const carrier = s.ball.carrierId === null ? null : (byId.get(s.ball.carrierId) ?? null);
  const receiver = s.ball.intendedReceiverId === null ? undefined : byId.get(s.ball.intendedReceiverId);
  // A listed team has a human only if the state names a controlled athlete for it.
  const listed: readonly Team[] = opts.humans ?? (opts.controlHome ? [] : ['home']);
  const humanIds = new Set<number>();
  const humanTeams = new Set<Team>();
  for (const team of listed) {
    const id = s.controlledId[team];
    if (id !== null && byId.has(id)) {
      humanIds.add(id);
      humanTeams.add(team);
    }
  }
  const styles: Record<Team, AiStyle> = {
    home: opts.styles?.home ?? s.aiStyle?.home ?? DEFAULT_AI_STYLE,
    away: opts.styles?.away ?? s.aiStyle?.away ?? DEFAULT_AI_STYLE,
  };
  const holes: Record<Team, Hole | null> = {
    home: styles.home === 'attacking' ? findHole(s, 'home') : null,
    away: styles.away === 'attacking' ? findHole(s, 'away') : null,
  };
  const ctx: Ctx = {
    s,
    byId,
    carrier,
    possession: carrier?.team ?? receiver?.team ?? null,
    profiles: resolveProfiles(s, opts, humanTeams, styles),
    humanIds,
    humanTeams,
    styles,
    holes,
    phases: {
      home: holes.home ? attackPhase(s, 'home', holes.home) : null,
      away: holes.away ? attackPhase(s, 'away', holes.away) : null,
    },
  };
  const pursuer = { home: pursuerId(ctx, 'home'), away: pursuerId(ctx, 'away') };
  const roles: Roles = {
    pursuer,
    cover: { home: coverId(ctx, 'home', pursuer.home), away: coverId(ctx, 'away', pursuer.away) },
    runner: { home: runnerId(ctx, 'home'), away: runnerId(ctx, 'away') },
  };

  for (const a of s.athletes) {
    if (humanIds.has(a.id)) continue;
    if (a.recoveryTicks > 0) {
      intents.set(a.id, { move: { ...ZERO } });
      continue;
    }
    const m = mindOf(ctx, a);
    const plan = a.role === 'keeper' ? keeperPlan(ctx, a, m) : fieldPlan(ctx, a, m, roles);
    intents.set(a.id, finish(ctx, a, m, plan));
  }
  return intents;
}
