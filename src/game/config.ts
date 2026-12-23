// Shared configuration. Owned by the lead.
// Movement speed, check range and ball speed are simulation tuning values owned by Worker A
// and live in src/game/match.ts, not here.

import type {
  AiProfile,
  Difficulty,
  MatchStats,
  MatchPreset,
  SpectateSpeed,
  Team,
  Vec,
} from './types';

/** Logical court. Goal mouth is centered vertically at each end. */
export const COURT = {
  width: 960,
  height: 540,
  /** Height of the goal opening on each end line. */
  goalMouth: 132,
  /** Ticks of stoppage after a regulation goal before kickoff. */
  goalStoppageTicks: 54,
} as const;

// Vertical distance from each post to the drawn crease line, shared by court and audio.
export const GOAL_CREASE_MARGIN = 30;

/** Goal opening vertical range: 204..336. A ball center exactly on a post counts as board impact. */
export const GOAL_TOP = (COURT.height - COURT.goalMouth) / 2;
export const GOAL_BOTTOM = GOAL_TOP + COURT.goalMouth;

/** Home scores when the ball crosses x = COURT.width; away scores at x = 0. */
export const GOAL_LINE_X: Record<Team, number> = { home: COURT.width, away: 0 };

export const TICKS_PER_SECOND = 60;
export const STEP_MS = 1000 / TICKS_PER_SECOND;
/** 90 seconds of active play. */
export const MATCH_TICKS = 90 * TICKS_PER_SECOND; // 5400

export const CENTER: Vec = { x: COURT.width / 2, y: COURT.height / 2 };

export type SpawnSlot = { id: number; role: 'field' | 'keeper'; position: Vec };

/**
 * Fixed kickoff slots with stable, globally unique athlete IDs.
 * Home (1-5) spawns left, away (6-10) spawns right as an exact mirror.
 * Keeper first, then outfielders: striker, two wings, defender.
 */
const HOME_SLOTS: readonly SpawnSlot[] = [
  { id: 1, role: 'keeper', position: { x: 36, y: 270 } },
  { id: 2, role: 'field', position: { x: 400, y: 270 } },
  { id: 3, role: 'field', position: { x: 300, y: 150 } },
  { id: 4, role: 'field', position: { x: 300, y: 390 } },
  { id: 5, role: 'field', position: { x: 180, y: 270 } },
];

const mirror = (slot: SpawnSlot): SpawnSlot => ({
  id: slot.id + 5,
  role: slot.role,
  position: { x: COURT.width - slot.position.x, y: slot.position.y },
});

export const SPAWNS: Record<Team, readonly SpawnSlot[]> = {
  home: HOME_SLOTS,
  away: HOME_SLOTS.map(mirror),
};

/** Home athlete the human controls at kickoff (the striker). */
export const KICKOFF_CONTROLLED_ID = 2;

/** Default facing toward the opponent goal after kickoff. */
export const KICKOFF_FACING: Record<Team, Vec> = {
  home: { x: 1, y: 0 },
  away: { x: -1, y: 0 },
};

/** Two matchups with contrasting original names and colors. Equal athlete stats. */
export const PRESETS: readonly MatchPreset[] = [
  {
    id: 'tide-vs-ember',
    home: { name: 'Tidewater Comets', color: '#2f80ed' },
    away: { name: 'Ember Forge', color: '#eb5757' },
    awayStyle: 'press',
  },
  {
    id: 'grove-vs-dusk',
    home: { name: 'Greenline Rovers', color: '#27ae60' },
    away: { name: 'Dusk Sentinels', color: '#9b51e0' },
    awayStyle: 'compact',
  },
];

// ---- Refinement contract ----

/** Weakest first. Strength must be monotonic in this order (checked by `npm run sim`). */
export const DIFFICULTIES: readonly Difficulty[] = ['rookie', 'amateur', 'pro', 'allstar', 'legend'];
/**
 * THE default AI level wherever the player picks one and has not: the solo opponent (landing screen) and the online
 * room level the host picks for the other eight athletes (lobby select, "Host your own room", the relay's fallback).
 * One value everywhere (checked by tests in each place that uses it).
 */
export const DEFAULT_DIFFICULTY: Difficulty = 'amateur';
/**
 * Not a default: the fixed level of a SOLO human's own teammates (play mode), so the player's side is not held back by
 * the opponent level they chose. Online, the host's room level applies to all eight AI athletes instead.
 */
export const TEAMMATE_DIFFICULTY: Difficulty = 'pro';

/**
 * Values per level, tuned by Worker B against the integrated simulation and checked with
 * `npm run sim` (docs/sim-report.md). Every field must stay monotonic from rookie to legend.
 *
 * Rookie and amateur are deliberately easy for new players: relative to pro they
 * react later, move slower, press late and rarely, check seldom and aim less precisely, but still
 * chase, pass, shoot and defend. Amateur sits 21.5% of the way from its earlier numbers toward a
 * slow, late-pressing, imprecise profile and rookie a further 6% beyond amateur, so rookie stays
 * weaker than amateur in every field (buildUpIQ and attackVariety keep their 0.2 / 0.4 ladder).
 * Pro and above are unchanged (pro also plays the human's AI teammates). Measure with
 * `npm run sim -- --novice`.
 */
export const DIFFICULTY_PROFILES: Readonly<Record<Difficulty, Readonly<AiProfile>>> = {
  rookie: {
    reactionTicks: 10,
    checkCadenceTicks: 31,
    aimErrorRad: 0.17,
    speedScale: 0.929,
    pressAggression: 0.395,
    shotRange: 236,
    passWillingness: 0.48,
    keeperSkill: 0.541,
    sprintUse: 0.437,
    mistakeRate: 0.033,
    buildUpIQ: 0.2,
    attackVariety: 0.2,
  },
  amateur: {
    reactionTicks: 9,
    checkCadenceTicks: 29,
    aimErrorRad: 0.158,
    speedScale: 0.937,
    pressAggression: 0.417,
    shotRange: 238,
    passWillingness: 0.492,
    keeperSkill: 0.56,
    sprintUse: 0.458,
    mistakeRate: 0.03,
    buildUpIQ: 0.4,
    attackVariety: 0.4,
  },
  pro: {
    reactionTicks: 6,
    checkCadenceTicks: 18,
    aimErrorRad: 0.09,
    speedScale: 0.98,
    pressAggression: 0.6,
    shotRange: 260,
    passWillingness: 0.6,
    keeperSkill: 0.7,
    sprintUse: 0.6,
    mistakeRate: 0.012,
    buildUpIQ: 0.6,
    attackVariety: 0.6,
  },
  allstar: {
    reactionTicks: 5,
    checkCadenceTicks: 15,
    aimErrorRad: 0.073,
    speedScale: 0.986,
    pressAggression: 0.682,
    shotRange: 271,
    passWillingness: 0.655,
    keeperSkill: 0.755,
    sprintUse: 0.639,
    mistakeRate: 0.009,
    buildUpIQ: 0.8,
    attackVariety: 0.8,
  },
  legend: {
    reactionTicks: 4,
    checkCadenceTicks: 12,
    aimErrorRad: 0.057,
    speedScale: 0.991,
    pressAggression: 0.765,
    shotRange: 282,
    passWillingness: 0.71,
    keeperSkill: 0.81,
    sprintUse: 0.682,
    mistakeRate: 0.005,
    buildUpIQ: 1,
    attackVariety: 1,
  },
};

export const SPECTATE_SPEEDS: readonly SpectateSpeed[] = [1, 2, 4, 8];

/**
 * Controls legend text. The lead's input.ts implements exactly these bindings (ACTION_KEYS);
 * Worker C renders this list. E and Enter also shoot/check but stay hidden aliases: never list them.
 */
/** Player-facing product name. */
export const GAME_NAME = 'Sportsball 9000';

/**
 * Controls shown to players. `label` is the full wording (how-to panel, lobby); `short` is the
 * compact wording for the one-row legend under the court (falls back to `label`).
 */
export type ControlEntry = { keys: readonly string[]; label: string; short?: string };

export const CONTROL_LEGEND: readonly ControlEntry[] = [
  { keys: ['W', 'A', 'S', 'D'], label: 'or arrows: move and aim', short: 'move · aim' },
  { keys: ['Shift'], label: 'tap to toggle sprint, hold to sprint', short: 'sprint: tap/hold' },
  { keys: ['Space'], label: 'pass (with ball) · switch (without)', short: 'pass · switch' },
  { keys: ['J'], label: 'shoot (with ball) · check (without)', short: 'shoot · check' },
  { keys: ['K'], label: 'pass', short: 'pass' },
  { keys: ['L'], label: 'switch player', short: 'switch' },
];

/**
 * Hitbox parity: every athlete, on either team, in every preset and kit shape, has this body
 * radius for collision, pickup and check geometry (simulation), and the court draws each
 * token inside this same bounding circle. No per-team, per-preset or per-shape geometry.
 */
export const ATHLETE_RADIUS = 12;

/** First-touch grace: a pass receiver cannot be checked for this many ticks after the catch. */
export const FIRST_TOUCH_GRACE_TICKS = 20;

/** Zeroed stats for a new match. */
export function createStats(): MatchStats {
  const team = () => ({ shots: 0, passes: 0, completedPasses: 0, checks: 0, possessionTicks: 0 });
  return { home: team(), away: team(), looseTicks: 0 };
}

/** Full stamina at kickoff. */
export const FULL_STAMINA = 1;
