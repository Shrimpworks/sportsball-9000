// AI styles: tactical personalities layered on top of the five difficulty levels.
//
// A style never changes the skill knobs (reaction, accuracy, sprint use, ...), which still come
// from the difficulty profile. It changes tactics only: where the athletes stand, who gets the
// pass, who runs where, and how the team presses. 'standard' is the original behaviour and the
// default everywhere; 'attacking' is the internal "attacking monster" (docs/ai-styles.md).
//
// This module is pure and snapshot-only: hole detection and phase detection read a MatchSnapshot
// and nothing else, so tests, the sim metrics and the AI itself all agree on what a "hole" is.
// Only + - * / and Math.sqrt are used (the ai.ts engine-determinism rule applies here too).

import { COURT } from './config';
import type { AiStyle, MatchSnapshot, Team, Vec } from './types';

// The type lives in types.ts (shared contract); re-exported here for the AI modules.
export type { AiStyle };
export const AI_STYLES: readonly AiStyle[] = ['standard', 'attacking'];
export const DEFAULT_AI_STYLE: AiStyle = 'standard';
export const isAiStyle = (v: unknown): v is AiStyle => v === 'standard' || v === 'attacking';

type AthleteView = MatchSnapshot['athletes'][number];

// ---- Team-relative geometry (kept local so this module has no dependency on ai.ts) ----

const attackSign = (team: Team): number => (team === 'home' ? 1 : -1);
const ownGoalX = (team: Team): number => (team === 'home' ? 0 : COURT.width);
/** Distance from the team's own goal line, upfield. */
export const depthOf = (team: Team, x: number): number => (x - ownGoalX(team)) * attackSign(team);
export const xAtDepth = (team: Team, depth: number): number => ownGoalX(team) + attackSign(team) * depth;
const mid = COURT.height / 2;
const dist = (a: Vec, b: Vec): number => {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
};
/** Distance from p to the segment a-b. */
const segmentDist = (p: Vec, a: Vec, b: Vec): number => {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  const t = len2 < 1e-9 ? 0 : Math.min(1, Math.max(0, ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2));
  return dist(p, { x: a.x + abx * t, y: a.y + aby * t });
};

// ---- Tuning ----

/** The box: attackers at least this deep, within BOX_HALF_HEIGHT of the center line. */
export const BOX_DEPTH = 780;
export const BOX_HALF_HEIGHT = 170;
/** Where a swarm attacks: a central spot in front of goal. */
export const BOX_SPOT_DEPTH = 830;
/** A hole needs the ball at least this deep (a lane or a gap near our own goal is no chance). */
export const HOLE_MIN_DEPTH = 520;
/** An open lane: no defender within this of the line from the ball to the box spot. */
const LANE_CLEAR = 34;
/** Level numbers or better in the zone ahead of the ball counts as a numerical advantage. */
const NUMBERS_NEEDED = 1;
/** A gap between defenders (or a defender and the board) at least this wide, near the middle. */
const GAP_MIN = 120;
/** Already-swarming teams (runners in the box) keep the swarm on with looser thresholds. */
const LANE_CLEAR_SWARMING = 24;
const NUMBERS_NEEDED_SWARMING = 0;
const GAP_MIN_SWARMING = 90;
const SWARMING_RUNNERS = 2;
/** A counter needs runners to cover all but this many of the defenders goal-side of the ball. */
const COUNTER_DEFENDER_SURPLUS = 2;
/** The ball must be short of this depth: past it the team is already attacking, not breaking. */
const COUNTER_MAX_DEPTH = 600;
/** A teammate this far ahead of the ball counts as a runner. */
const RUNNER_LEAD = 60;

export type Hole = {
  /** A hole is on: swarm. */
  open: boolean;
  why: 'lane' | 'numbers' | 'gap' | 'none';
  /** Where to attack: x at BOX_SPOT_DEPTH, y in the middle of the gap or lane. */
  spot: Vec;
  /** Attackers minus defenders in the zone ahead of the ball. */
  numbers: number;
  /** Own outfielders already in the box. */
  runnersInBox: number;
};

const NO_HOLE = (team: Team): Hole => ({
  open: false,
  why: 'none',
  spot: { x: xAtDepth(team, BOX_SPOT_DEPTH), y: mid },
  numbers: 0,
  runnersInBox: 0,
});

const outfield = (s: MatchSnapshot, team: Team): AthleteView[] =>
  s.athletes.filter((a) => a.team === team && a.role === 'field');

const inBox = (team: Team, p: Vec): boolean => depthOf(team, p.x) >= BOX_DEPTH && Math.abs(p.y - mid) <= BOX_HALF_HEIGHT;

/**
 * Detect a hole in the opposing defence for `team`, from the ball's position. Cheap and
 * deterministic: an open lane from the ball to the box, a numerical advantage in the zone ahead of
 * the ball, or a wide gap between defenders in the final third. Teams that already have runners
 * in the box use looser thresholds, so the swarm does not flicker on and off tick to tick.
 */
export function findHole(s: MatchSnapshot, team: Team): Hole {
  const ball = s.ball.position;
  const bd = depthOf(team, ball.x);
  const mine = outfield(s, team);
  const runnersInBox = mine.filter((a) => inBox(team, a.position)).length;
  const swarming = runnersInBox >= SWARMING_RUNNERS;
  const base = NO_HOLE(team);
  if (bd < HOLE_MIN_DEPTH) return { ...base, runnersInBox };

  const defenders = outfield(s, team === 'home' ? 'away' : 'home');
  const spot = base.spot;

  // Numbers: attackers (incl. the carrier) vs defenders in the zone from just behind the ball up.
  const zone = bd - 40;
  const attackers = mine.filter((a) => depthOf(team, a.position.x) >= zone).length;
  const defending = defenders.filter((d) => depthOf(team, d.position.x) >= zone).length;
  const numbers = attackers - defending;

  // Lane: nothing between the ball and the box spot.
  let laneGap = Infinity;
  for (const d of defenders) laneGap = Math.min(laneGap, segmentDist(d.position, ball, spot));
  const laneOpen = bd >= HOLE_MIN_DEPTH && laneGap >= (swarming ? LANE_CLEAR_SWARMING : LANE_CLEAR);

  // Gap: the widest vertical opening between defenders in the final third (boards count as edges).
  const need = swarming ? GAP_MIN_SWARMING : GAP_MIN;
  const ys = defenders
    .filter((d) => depthOf(team, d.position.x) >= HOLE_MIN_DEPTH)
    .map((d) => d.position.y)
    .sort((a, b) => a - b);
  const edges = [20, ...ys, COURT.height - 20];
  let gapWidth = 0;
  let gapY = mid;
  for (let i = 1; i < edges.length; i += 1) {
    const lo = edges[i - 1]!;
    const hi = edges[i]!;
    const w = hi - lo;
    const c = (hi + lo) / 2;
    // Prefer wide gaps near the middle of the court.
    if (w > gapWidth && Math.abs(c - mid) <= 190) {
      gapWidth = w;
      gapY = c;
    }
  }
  const gapOpen = bd >= HOLE_MIN_DEPTH + 80 && gapWidth >= need;

  const numbersOn = bd >= HOLE_MIN_DEPTH + 40 && numbers >= (swarming ? NUMBERS_NEEDED_SWARMING : NUMBERS_NEEDED);
  const why: Hole['why'] = laneOpen ? 'lane' : numbersOn ? 'numbers' : gapOpen ? 'gap' : 'none';
  const spotY = why === 'gap' ? gapY : mid;
  return { open: why !== 'none', why, spot: { x: spot.x, y: spotY }, numbers, runnersInBox };
}

export type AttackPhase = 'defend' | 'counter' | 'build' | 'swarm';

/** Who has the ball: the carrier's team, else the intended receiver's, else nobody. */
export function possessionOf(s: MatchSnapshot): Team | null {
  const byId = (id: number | null) => (id === null ? undefined : s.athletes.find((a) => a.id === id));
  return byId(s.ball.carrierId)?.team ?? byId(s.ball.intendedReceiverId)?.team ?? null;
}

/**
 * The attacking style's phase for `team` right now.
 * - `defend`: the other team has the ball (or nobody does): counter-press, then recover.
 * - `swarm`: possession and a hole in the defence: commit runners.
 * - `counter`: possession short of the final third with a runner already ahead of the ball and at
 *   most COUNTER_DEFENDER_SURPLUS more defenders goal-side than runners (a break with the numbers).
 * - `build`: otherwise: work it up the flanks (and drop back / recycle when blocked).
 */
export function attackPhase(s: MatchSnapshot, team: Team, hole: Hole = findHole(s, team)): AttackPhase {
  if (possessionOf(s) !== team) return 'defend';
  if (hole.open) return 'swarm';
  const ball = s.ball.position;
  const bd = depthOf(team, ball.x);
  if (bd < COUNTER_MAX_DEPTH) {
    const goalSide = outfield(s, team === 'home' ? 'away' : 'home').filter((d) => depthOf(team, d.position.x) > bd).length;
    const runners = outfield(s, team).filter((a) => depthOf(team, a.position.x) >= bd + RUNNER_LEAD).length;
    if (runners >= 1 && runners >= goalSide - COUNTER_DEFENDER_SURPLUS) return 'counter';
  }
  return 'build';
}

// ---- Pass scoring (pure) ----

/** Features of one candidate pass, computed by ai.ts from the snapshot. */
export type PassFeatures = {
  /** Depth gained toward the opposing goal (negative = backward), in units. */
  gain: number;
  /** The receiver is out wide (a winger on the touchline). */
  wide: boolean;
  /** The receiver is on the same flank as the passer (or the passer is central): a pass along the line. */
  sameFlank: boolean;
  /** Sideways distance of the pass in units (a long wing-to-wing switch is not tiki-taka). */
  lateral: number;
  /** Pass length in units. */
  distance: number;
  /** A third teammate within reach of both passer and receiver (a triangle to play one-twos in). */
  triangle: boolean;
  /** Defenders whose depth lies between passer and receiver (line-breaking). */
  breaks: number;
  /** The receiver is within this many units of the hole spot (0 when there is no hole). */
  holeProximity: number;
  /** Nearest defender to the receiver, in units. */
  pressure: number;
  /** The carrier is pressed and this is a backward outlet. */
  safeOutlet: boolean;
  /** Phase of play. */
  phase: AttackPhase;
};

/** Weights of the pass score; the style is defined by these. */
export const PASS_WEIGHTS = {
  /** Per 100 units of depth gained. */
  gain: 1.0,
  /** A wide receiver on the passer's own flank, in build-up (work it up the line). */
  wide: 1.4,
  /** Per 160 units of sideways travel beyond LATERAL_FREE: wing-to-wing switches are costly. */
  lateral: 1.2,
  /** Short passes are the tiki-taka currency: full weight up to SHORT_PASS, fading to 0 at LONG_PASS. */
  short: 1.1,
  triangle: 0.9,
  /** Per defender line broken (max 2). */
  lineBreak: 0.8,
  /** Receiver close to the hole: full weight at 0, none at HOLE_REACH. */
  hole: 1.6,
  /** Receiver marked within PRESSED units. */
  pressed: 1.8,
  /** Backward outlet while the carrier is pressed. */
  outlet: 1.5,
  /** In the counter, the vertical pass is the point. */
  counterGain: 0.8,
} as const;
export const SHORT_PASS = 150;
export const LATERAL_FREE = 120;
export const LONG_PASS = 300;
export const HOLE_REACH = 300;
export const PRESSED = 75;

export function passScore(f: PassFeatures): number {
  const w = PASS_WEIGHTS;
  const shortness = f.distance <= SHORT_PASS ? 1 : f.distance >= LONG_PASS ? 0 : (LONG_PASS - f.distance) / (LONG_PASS - SHORT_PASS);
  let score = (w.gain * f.gain) / 100;
  if (f.phase === 'counter') score += (w.counterGain * Math.max(0, f.gain)) / 100;
  if (f.wide && f.sameFlank && f.phase !== 'swarm') score += w.wide;
  if (f.lateral > LATERAL_FREE) score -= (w.lateral * (f.lateral - LATERAL_FREE)) / 160;
  score += w.short * shortness;
  if (f.triangle) score += w.triangle;
  score += w.lineBreak * Math.min(2, f.breaks);
  if (f.holeProximity < HOLE_REACH) score += (w.hole * (HOLE_REACH - f.holeProximity)) / HOLE_REACH;
  if (f.pressure < PRESSED) score -= (w.pressed * (PRESSED - f.pressure)) / PRESSED;
  if (f.safeOutlet) score += w.outlet;
  return score;
}
