// Authoritative match simulation (Worker A, Task 1A).
//
// The browser driver calls stepMatch once per fixed 60 Hz tick. AI and input only supply
// intents; this module is the only code that mutates MatchState.
//
// Tick order while playing:
//   1. Accept a legal human switch (explicit switch, or pass while the controlled athlete is
//      not carrying), then route human movement to the controlled athlete.
//   2. Move every athlete (stable ID order): facing snaps to the held direction (the aim),
//      velocity accelerates toward it, sprint spends stamina.
//   3. Resolve shoot/check and pass actions in stable ID order, aimed along facing.
//   4. Move the ball: carried balls follow the carrier, loose balls travel a swept path with
//      board rebounds; first contact along the path wins possession, otherwise a goal-plane
//      crossing inside the opening scores.
//   5. Count stats, run the clock, apply any goal, decay timers, auto-switch, refresh the
//      pass preview.

import {
  ATHLETE_RADIUS,
  CENTER,
  COURT,
  createStats,
  DEFAULT_DIFFICULTY,
  FIRST_TOUCH_GRACE_TICKS,
  FULL_STAMINA,
  GOAL_BOTTOM,
  GOAL_TOP,
  KICKOFF_CONTROLLED_ID,
  KICKOFF_FACING,
  MATCH_TICKS,
  SPAWNS,
} from './config';
import { noise } from './rng';
import type {
  Athlete,
  AutoSwitchState,
  Difficulty,
  HumanIntents,
  Intent,
  MatchEvent,
  MatchPreset,
  MatchSetup,
  MatchState,
  Team,
  Vec,
} from './types';

/** Simulation tuning. Distances in logical units, speeds in units per tick. Equal for both teams. */
export const TUNING = {
  /** Athlete body radius (shared config ATHLETE_RADIUS), used for board clamping. */
  athleteRadius: ATHLETE_RADIUS,
  fieldSpeed: 3.2,
  carrierSpeed: 2.8,
  keeperSpeed: 2.5,
  /** Keepers stay within this depth from their end line. */
  keeperBoxDepth: 100,
  /** Keepers stay within this margin above and below the goal opening. */
  keeperBoxMargin: 40,
  /** A carried ball sits this far ahead of the carrier along facing. */
  carryOffset: 16,
  /** Contact radius for collecting a slow loose ball. */
  pickupRadius: 18,
  /** Contact radius for the intended receiver of a pass at any ball speed. */
  receiveRadius: 20,
  /** Contact radius for anyone else intercepting a fast ball. */
  interceptRadius: 12,
  keeperInterceptRadius: 18,
  /** At or below this speed a loose ball is collectable at pickupRadius. */
  slowBallSpeed: 4,
  passSpeed: 9,
  shotSpeed: 14,
  /**
   * Keeper shootOrCheck release speed. Lower than shotSpeed so clearances land around midfield
   * and become collectable sooner instead of rolling the length of the court.
   */
  clearanceSpeed: 14,
  /** Per-tick velocity multiplier for a loose ball. */
  ballFriction: 0.98,
  ballStopSpeed: 0.05,
  /** Velocity kept on the normal axis after a board or post impact. */
  boardRestitution: 0.8,
  /** Center-to-center reach of a check. */
  checkRange: 36,
  /** Cosine of the half-angle of the check cone ahead of the checker (60 degrees). */
  checkConeCos: 0.5,
  /**
   * Speed of the ball knocked loose by a check (spills sideways, toward court center). Below
   * slowBallSpeed so the spill is quickly playable instead of rolling the length of the court.
   */
  knockSpeed: 2.5,
  /** The spilled ball appears this far from the carrier, out of the checker's pickup reach. */
  knockOffset: 18,
  /** Ticks a checked athlete cannot move or act. */
  checkRecoveryTicks: 30,
  /** Ticks a checked athlete cannot re-collect the ball. */
  checkedPickupBlockTicks: 45,
  /** Ticks a passer or shooter cannot re-collect its own release. */
  releasePickupBlockTicks: 12,
  /** Velocity change per tick toward the held direction. */
  accel: 0.4,
  /** Velocity change per tick when releasing or reversing. */
  decel: 0.5,
  /** Top-speed multiplier while sprinting. */
  sprintMultiplier: 1.35,
  /** Stamina spent per sprinting tick (full bar = 150 ticks, 2.5 s). */
  staminaDrain: 1 / 150,
  /** Stamina regained per non-sprinting tick (full bar = 240 ticks, 4 s). */
  staminaRegen: 1 / 240,
  /** After exhaustion, sprint cannot restart until stamina reaches this level (~1 s). */
  sprintRestartStamina: 0.25,
  /** Cosine of the pass cone half-angle around the aim (60 degrees). */
  passConeCos: 0.5,
  /** Ticks a new nearest home outfielder must stay nearest before auto-switch takes it. */
  autoSwitchTicks: 30,
  /**
   * Auto-switch stickiness: the nearest home outfielder takes control only while it is at least
   * this many units closer to the ball than the controlled athlete, for the whole window.
   */
  autoSwitchMargin: 25,
  /** After an accepted manual switch, auto-switch is suppressed for this many ticks (1 s). */
  manualSwitchHoldTicks: 60,
  /**
   * Defensive switching (human seats): the margin, in ticks of interception time, by which the
   * best-placed defender must beat the controlled one before auto-switch takes it, and the
   * sampling step (units) along the carrier's run when estimating who can cut it off.
   */
  defendMarginTicks: 60,
  defendSampleStep: 12,
  /** Defensive auto-switch window (longer than autoSwitchTicks: the best defender keeps changing mid-attack). */
  defendSwitchTicks: 45,
  /** Keeper control: how long a human-controlled keeper may hold the ball (4 s). */
  keeperHoldTicks: 240,
  /**
   * First-touch grace: ticks a pass receiver cannot be checked after it collects the pass
   * (config constant; pass receptions only, never loose-ball collects).
   */
  firstTouchGraceTicks: FIRST_TOUCH_GRACE_TICKS,
  /**
   * Loose-ball pickup grace: ticks a field player cannot be checked after collecting a loose
   * ball (any pickup that is not a pass reception; a check-knocked ball too, so a steal is
   * protected as well). 15 ticks (a quarter second) is the default; set 0 to turn it off.
   */
  looseGraceTicks: 15,
  /**
   * Rear-cone shielding (OFF, not enabled): a check fails when the checker stands inside the
   * rear cone of the carrier's facing, i.e. dot(carrier.facing, unit(checker - carrier)) is
   * below -shieldBehindCos. Any value above 1 disables it; 0.866 would shield a 30 degree cone.
   */
  shieldBehindCos: 2,
  /**
   * Idle seat: a human seat whose input has been fully neutral (no direction, action or sprint)
   * for this many consecutive playing ticks (1.5 s) is idle. Online that is an AFK, blurred or
   * dropped player (the relay fills neutral input); nobody plays for it. An idle seat's control
   * never auto-switches (its athlete stays put) and its controlled outfielder gets the passive
   * collision tackle below. Any real input ends idleness at once.
   */
  idleSeatTicks: 90,
  /**
   * Collision tackle (idle seats only): an opposing carrier that runs INTO the idle controlled
   * outfielder loses the ball through the normal check knock. All of these must hold on the tick:
   * centers within tackleContactRange (bodies touching), closing speed (carrier velocity minus
   * defender velocity, along the line to the defender) at least tackleClosingSpeed, the approach
   * within the tackleApproachCos cone of that line, and the carrier's ball side (facing) toward the
   * defender within tackleBallSideCos. Closing speed is |v| * cos(approach), so a full sprint
   * (3.78) tackles up to the 45 degree cone edge and a plain carry (2.8) only within about 27
   * degrees of head-on; walking into it (below 2.5 head-on) or brushing past never does.
   */
  tackleContactRange: 2 * ATHLETE_RADIUS,
  tackleClosingSpeed: 2.5,
  tackleApproachCos: 0.7,
  tackleBallSideCos: 0.5,
} as const;

/**
 * Extra fast-ball reach (units) a keeper gets at higher difficulty levels, so a strong side's
 * goal is harder to score on and legend mirrors stay within the 3-5 goals rule. All zero for
 * now: with the phase 2 AI, keeperSpeed 2.5 alone puts pro/allstar/legend at 3.4/3.9/4.2 goals.
 * Raise allstar/legend (about +1/+2 took 1 goal off legend) if attacks get sharper. It depends ONLY
 * on the difficulty of the keeper's own team (`state.difficulty[keeper.team]`), never on which
 * side it is, the preset or the kit, so mirrored matchups stay exactly symmetric. The shared
 * hitbox (ATHLETE_RADIUS, HITBOX) is unchanged: this adds to the keeper's catch reach only.
 */
export const KEEPER_REACH_BONUS: Record<Difficulty, number> = {
  rookie: 0,
  amateur: 0,
  pro: 0,
  allstar: 0,
  legend: 0,
};

/**
 * Ball size implied by the contact rule. Every athlete of both teams uses the shared config
 * ATHLETE_RADIUS whatever its kit or drawn shape; a ball touches an athlete when their centers
 * are within ATHLETE_RADIUS + BALL_RADIUS (= pickupRadius).
 */
export const BALL_RADIUS = TUNING.pickupRadius - TUNING.athleteRadius;

/**
 * Every contact distance in the rules. None depends on team, preset, kit or ID; the only
 * distinction is keeper vs outfielder for fast-ball reach, identical for both teams.
 */
export const HITBOX = {
  athleteRadius: ATHLETE_RADIUS,
  ballRadius: BALL_RADIUS,
  carryOffset: TUNING.carryOffset,
  pickupRadius: TUNING.pickupRadius,
  receiveRadius: TUNING.receiveRadius,
  interceptRadius: TUNING.interceptRadius,
  keeperInterceptRadius: TUNING.keeperInterceptRadius,
  checkRange: TUNING.checkRange,
  checkConeCos: TUNING.checkConeCos,
  knockOffset: TUNING.knockOffset,
} as const;

const TEAMS: readonly Team[] = ['home', 'away'];
/** Noise channel for the per-tick fair coin (which team resolves first on exact ties). */
const FAIR_COIN_CHANNEL = 0x5f1de;
const IDLE: Intent = { move: { x: 0, y: 0 } };
const EPS = 1e-9;

// ---------------------------------------------------------------------------
// Public API

/** `setup` defaults: amateur vs amateur, seed 1. The driver always passes a fresh seed. */
export function createMatch(
  preset: MatchPreset,
  setup: Partial<Omit<MatchSetup, 'preset'>> = {},
): MatchState {
  const humanTeams: readonly Team[] = setup.humans ?? ['home'];
  const athletes: Athlete[] = TEAMS.flatMap((team) =>
    SPAWNS[team].map((slot) => ({
      id: slot.id,
      team,
      role: slot.role,
      position: { ...slot.position },
      facing: { ...KICKOFF_FACING[team] },
      spawn: { ...slot.position },
      recoveryTicks: 0,
      graceTicks: 0,
      holdTicks: 0,
      velocity: { x: 0, y: 0 },
      stamina: FULL_STAMINA,
    })),
  );
  const state: MatchState = {
    preset,
    phase: 'playing',
    ticksRemaining: MATCH_TICKS,
    stoppageTicks: 0,
    score: { home: 0, away: 0 },
    lastScoringTeam: null,
    athletes,
    controlledId: {
      home: humanTeams.includes('home') ? kickoffControlledId('home') : null,
      away: humanTeams.includes('away') ? kickoffControlledId('away') : null,
    },
    passTargetId: { home: null, away: null },
    ball: freshBall(),
    difficulty: setup.difficulty ?? { home: DEFAULT_DIFFICULTY, away: DEFAULT_DIFFICULTY },
    // Only stored when a side is not standard, so a default match's state and hash are unchanged.
    ...(setup.aiStyle && (setup.aiStyle.home !== 'standard' || setup.aiStyle.away !== 'standard')
      ? { aiStyle: { home: setup.aiStyle.home, away: setup.aiStyle.away } }
      : {}),
    seed: setup.seed ?? 1,
    tick: 0,
    autoSwitch: { home: freshAutoSwitch(), away: freshAutoSwitch() },
    idleTicks: { home: 0, away: 0 },
    stats: createStats(),
    events: [],
  };
  refreshPassTarget(state);
  return state;
}

/** Events older than this many ticks are dropped each step (3 s: covers any confirm lag). */
export const EVENT_WINDOW_TICKS = 180;

/** Append an event for the current tick. */
function emit(state: MatchState, e: Omit<MatchEvent, 'tick'>): void {
  state.events.push({ tick: state.tick, ...e });
}

/** Drop events that fell out of the window; events are appended in tick order. */
function trimEvents(state: MatchState): void {
  const cutoff = state.tick - EVENT_WINDOW_TICKS;
  let n = 0;
  while (n < state.events.length && state.events[n]!.tick <= cutoff) n += 1;
  if (n > 0) state.events.splice(0, n);
}

/**
 * Events with `fromTick < tick <= toTick`, in emission order. Pass the last tick already shown as
 * `fromTick` and the confirmed tick as `toTick`; only events inside the retained window exist.
 */
export function eventsBetween(
  state: Readonly<MatchState>,
  fromTick: number,
  toTick: number,
): readonly MatchEvent[] {
  return state.events.filter((e) => e.tick > fromTick && e.tick <= toTick);
}

const freshAutoSwitch = (): AutoSwitchState => ({ candidateId: null, ticks: 0 });

/** The outfielder a team's human controls at kickoff: home's striker, away's mirror image of it. */
function kickoffControlledId(team: Team): number {
  const slot = SPAWNS.home.findIndex((x) => x.id === KICKOFF_CONTROLLED_ID);
  return SPAWNS[team][slot]!.id;
}

/**
 * Advance one tick. `human` is the intent of the home human (solo play, and the AI driving the
 * home slot in spectate); pass a `HumanIntents` map instead for two humans (online play). A team
 * with a control slot but no entry in the map has no human input: its controlled athlete then
 * follows the `cpu` map like every other athlete, or idles without an entry.
 *
 * The step appends tick-tagged `MatchEvent`s (goal, kickoff, full time, shot, pass, receive,
 * check) to `state.events` and drops those older than EVENT_WINDOW_TICKS. Events never influence
 * play and are excluded from `hashMatchState`.
 */
export function stepMatch(state: MatchState, human: Intent, cpu: ReadonlyMap<number, Intent>): void;
export function stepMatch(state: MatchState, humans: HumanIntents, cpu: ReadonlyMap<number, Intent>): void;
export function stepMatch(
  state: MatchState,
  input: Intent | HumanIntents,
  cpu: ReadonlyMap<number, Intent>,
): void {
  const humans: HumanIntents = 'move' in input ? { home: input } : input;
  if (state.phase === 'finished') return;
  state.tick += 1;
  trimEvents(state);

  if (state.phase === 'goal') {
    state.stoppageTicks = Math.max(0, state.stoppageTicks - 1);
    if (state.stoppageTicks === 0) {
      kickoff(state);
      emit(state, { type: 'kickoff', team: null, athleteId: null, x: CENTER.x, y: CENTER.y });
    }
    return;
  }

  // A team's slot is a HUMAN seat this tick when it has a human intent and its controlled athlete
  // has no entry in the cpu map (play mode leaves it out; spectate drives it with the AI). Human
  // seats get the defensive switch targeting and keeper control; AI-driven slots keep the old
  // rules exactly, so AI-vs-AI play is unchanged.
  const seats: Record<Team, boolean> = { home: false, away: false };
  for (const team of TEAMS) {
    const id = state.controlledId[team];
    seats[team] = id !== null && humans[team] !== undefined && !cpu.has(id);
    // Idle-seat counter (see TUNING.idleSeatTicks): consecutive fully neutral human ticks, capped.
    const h = humans[team];
    state.idleTicks[team] = seats[team] && h !== undefined && isNeutral(h) ? Math.min(state.idleTicks[team] + 1, TUNING.idleSeatTicks) : 0;
  }
  const idle: Record<Team, boolean> = {
    home: state.idleTicks.home >= TUNING.idleSeatTicks,
    away: state.idleTicks.away >= TUNING.idleSeatTicks,
  };

  // Resolution order for actions and equal-time ball contacts. A seeded per-tick coin decides
  // which team goes first, so neither side wins exact ties by construction (home IDs are
  // lower). IDs only order teammates.
  const firstTeam: Team = noise(state.seed, state.tick, FAIR_COIN_CHANNEL) < 0.5 ? 'home' : 'away';
  const ordered = [...state.athletes].sort(
    (a, b) => Number(a.team !== firstTeam) - Number(b.team !== firstTeam) || a.id - b.id,
  );

  // 1. Switch first, so this tick's human movement drives the newly controlled athlete.
  //    Space emits `pass`; without the ball it is a switch request. Teams are independent here,
  //    so the order of the two loops cannot matter.
  const humanIntent: Partial<Record<Team, Intent>> = {};
  for (const team of TEAMS) {
    const human = humans[team];
    if (state.controlledId[team] === null || human === undefined) continue;
    const switchRequest =
      human.action === 'switch' ||
      (human.action === 'pass' && state.ball.carrierId !== state.controlledId[team]);
    if (switchRequest && trySwitch(state, team, seats[team])) {
      state.autoSwitch[team] = {
        candidateId: null,
        ticks: 0,
        manualHoldTicks: TUNING.manualSwitchHoldTicks,
      };
    }
    humanIntent[team] = switchRequest ? { move: human.move, sprint: human.sprint === true } : human;
  }
  const intentFor = (a: Athlete): Intent =>
    (a.id === state.controlledId[a.team] ? humanIntent[a.team] : undefined) ?? cpu.get(a.id) ?? IDLE;
  const humanDriven = (a: Athlete): boolean =>
    a.id === state.controlledId[a.team] && humanIntent[a.team] !== undefined && !cpu.has(a.id);

  // 2. Movement.
  for (const a of ordered) {
    if (a.recoveryTicks > 0) {
      a.velocity = { x: 0, y: 0 };
      a.stamina = Math.min(FULL_STAMINA, a.stamina + TUNING.staminaRegen);
      continue;
    }
    moveAthlete(state, a, intentFor(a), humanDriven(a));
  }

  // 3. Actions.
  for (const a of ordered) {
    if (a.recoveryTicks > 0) continue;
    const action = intentFor(a).action;
    if (action === 'shootOrCheck') {
      if (state.ball.carrierId === a.id) shoot(state, a, a.role === 'keeper' && seats[a.team] && a.id === state.controlledId[a.team]);
      else check(state, a);
    } else if (action === 'pass') {
      if (state.ball.carrierId === a.id) pass(state, a);
    }
  }
  // An idle seat does not play, but a carrier that runs into its athlete is still tackled. At most
  // one seat can apply (the carrier's own seat cannot tackle it), so the team order cannot matter.
  for (const team of TEAMS) {
    if (idle[team]) collisionTackle(state, team);
  }

  // First-touch grace counts down once per tick after the actions have read it, and before
  // the ball phase may grant a new one. A reception on tick T therefore protects ticks
  // T+1 .. T+firstTouchGraceTicks, exactly.
  for (const a of state.athletes) {
    if (a.graceTicks > 0) a.graceTicks -= 1;
  }

  // 4. Ball.
  const goal = advanceBall(state, ordered, seats);

  // 5. Stats, clock, goal, timers, auto-switch, preview.
  if (goal) {
    state.score[goal] += 1;
    state.lastScoringTeam = goal;
    emit(state, {
      type: 'goal',
      team: goal,
      athleteId: state.ball.carrierId,
      x: state.ball.position.x,
      y: state.ball.position.y,
      score: { ...state.score },
    });
    state.ball.carrierId = null;
    state.ball.velocity = { x: 0, y: 0 };
    state.ball.intendedReceiverId = null;
  }
  const holder = findAthlete(state, state.ball.carrierId);
  if (holder) state.stats[holder.team].possessionTicks += 1;
  else state.stats.looseTicks += 1;

  state.ticksRemaining = Math.max(0, state.ticksRemaining - 1);
  if (state.ticksRemaining === 0) {
    state.phase = 'finished';
    state.stoppageTicks = 0;
    emit(state, {
      type: 'fullTime',
      team: null,
      athleteId: null,
      x: state.ball.position.x,
      y: state.ball.position.y,
      score: { ...state.score },
    });
  } else if (goal) {
    state.phase = 'goal';
    state.stoppageTicks = COURT.goalStoppageTicks;
  }

  for (const a of state.athletes) {
    if (a.recoveryTicks > 0) a.recoveryTicks -= 1;
  }
  if (state.ball.pickupBlockedTicks > 0) {
    state.ball.pickupBlockedTicks -= 1;
    if (state.ball.pickupBlockedTicks === 0) state.ball.pickupBlockedId = null;
  }

  if (state.phase === 'playing') {
    for (const team of TEAMS) {
      if (seats[team]) updateKeeperControl(state, team);
      updateAutoSwitch(state, team, seats[team], idle[team]);
    }
  }
  refreshPassTarget(state);
}

/**
 * Stable fingerprint of a match state for desync detection (online play) and tests. It
 * hashes a canonical form: object keys sorted, `undefined` fields skipped, `-0` read as `0`,
 * so two states that serialize to the same JSON values always agree, whatever their key order
 * or whether one went through JSON. 53-bit cyrb53 over the canonical text, as 14 hex digits.
 * Not cryptographic.
 */
export function hashMatchState(state: Readonly<MatchState>): string {
  // Cue events are presentation only: excluded so a cue-log difference can never desync a match.
  const text = canonicalText({ ...state, events: undefined });
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(16).padStart(14, '0');
}

function canonicalText(v: unknown): string {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v === 0 ? 0 : v) : `n:${String(v)}`;
  if (v === null) return 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalText).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalText(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * AI-vs-AI helper: the `HumanIntents` that let the AI drive every control slot, feeding each
 * controlled athlete its own entry from the `cpu` map (idle without one). Works for mirrored
 * states, whose slot sits on the away side.
 */
export function aiHumans(
  state: Readonly<MatchState>,
  cpu: ReadonlyMap<number, Intent>,
): HumanIntents {
  const out: HumanIntents = {};
  for (const team of TEAMS) {
    const id = state.controlledId[team];
    if (id !== null) out[team] = cpu.get(id) ?? IDLE;
  }
  return out;
}

/**
 * The teammate outfielder `passerId` would pass to right now: inside the pass cone around its
 * facing (the aim), best aligned first, then nearer, then lower ID. Null when nobody is inside.
 * Used for both the preview (`passTargetId`) and pass execution.
 */
export function passTargetFor(state: Readonly<MatchState>, passerId: number): number | null {
  const passer = state.athletes.find((a) => a.id === passerId);
  if (!passer) return null;
  let best: { id: number; align: number; dist: number } | null = null;
  for (const mate of state.athletes) {
    if (mate.id === passer.id || mate.team !== passer.team || mate.role !== 'field') continue;
    const d = sub(mate.position, passer.position);
    const dist = length(d);
    if (dist < EPS) continue;
    const forward = dot(passer.facing, d);
    if (forward <= EPS) continue;
    const align = forward / dist;
    if (align < TUNING.passConeCos - EPS) continue;
    if (
      !best ||
      align > best.align + EPS ||
      (Math.abs(align - best.align) <= EPS &&
        (dist < best.dist - EPS || (Math.abs(dist - best.dist) <= EPS && mate.id < best.id)))
    ) {
      best = { id: mate.id, align, dist };
    }
  }
  return best ? best.id : null;
}

// ---------------------------------------------------------------------------
// Phases

function freshBall(): MatchState['ball'] {
  return {
    position: { ...CENTER },
    velocity: { x: 0, y: 0 },
    carrierId: null,
    intendedReceiverId: null,
    pickupBlockedId: null,
    pickupBlockedTicks: 0,
  };
}

function kickoff(state: MatchState): void {
  for (const a of state.athletes) {
    a.position = { ...a.spawn };
    a.facing = { ...KICKOFF_FACING[a.team] };
    a.recoveryTicks = 0;
    a.graceTicks = 0;
    a.holdTicks = 0;
    a.velocity = { x: 0, y: 0 };
    a.stamina = FULL_STAMINA;
  }
  state.ball = freshBall();
  for (const team of TEAMS) {
    if (state.controlledId[team] !== null) state.controlledId[team] = kickoffControlledId(team);
    state.autoSwitch[team] = freshAutoSwitch();
  }
  state.phase = 'playing';
  state.stoppageTicks = 0;
  refreshPassTarget(state);
}

function refreshPassTarget(state: MatchState): void {
  for (const team of TEAMS) {
    const id = state.controlledId[team];
    state.passTargetId[team] = id !== null && state.ball.carrierId === id ? passTargetFor(state, id) : null;
  }
}

/**
 * Legal only while the team is defending or the ball is loose. Keepers are never eligible.
 * On a human seat with the opponent attacking, the target is the best-placed DEFENDER (see
 * rankDefenders); presses inside the manual hold window cycle down that ranking, so repeated
 * presses visit different defenders instead of ping-ponging. Otherwise: nearest to the ball.
 */
function trySwitch(state: MatchState, team: Team, humanSeat: boolean): boolean {
  const current = state.controlledId[team];
  if (current === null || teamHoldsBall(state, team)) return false;
  let best: number | null;
  const threat = humanSeat ? defensiveThreat(state, team) : null;
  if (threat) {
    const ranking = rankDefenders(state, team, threat);
    const at = ranking.indexOf(current);
    const cycling = (state.autoSwitch[team].manualHoldTicks ?? 0) > 0;
    best =
      cycling && at >= 0 && ranking.length > 1
        ? ranking[(at + 1) % ranking.length]!
        : (ranking.find((id) => id !== current) ?? null);
  } else {
    best = nearestOutfielder(state, team, current);
  }
  if (best === null) return false;
  state.controlledId[team] = best;
  return true;
}

/**
 * When a team does not hold the ball, its control moves to the outfielder best placed to take
 * over: on a human seat against an attack, the best defender (interception time); otherwise the
 * one nearest the ball. The candidate must beat the controlled athlete by `autoSwitchMargin`
 * units (or `defendMarginTicks` of interception time) for `autoSwitchTicks` consecutive ticks.
 * A manual switch opens a `manualSwitchHoldTicks` grace window that suppresses this, so a
 * manual pick sticks. An idle seat (TUNING.idleSeatTicks) never auto-switches: nobody plays for
 * it, so its controlled athlete stays put and the window restarts once the player is back.
 */
function updateAutoSwitch(state: MatchState, team: Team, humanSeat: boolean, idleSeat = false): void {
  const current = state.controlledId[team];
  if (current === null) return;
  const auto = state.autoSwitch[team];
  const hold = auto.manualHoldTicks ?? 0;
  if (hold > 1) {
    state.autoSwitch[team] = { candidateId: null, ticks: 0, manualHoldTicks: hold - 1 };
    return;
  }
  if (hold === 1 || idleSeat) {
    // Last held tick (absent means 0 per the contract), or an idle seat.
    state.autoSwitch[team] = freshAutoSwitch();
    return;
  }
  let best: number | null = null;
  if (!teamHoldsBall(state, team)) {
    const threat = humanSeat ? defensiveThreat(state, team) : null;
    if (threat) {
      best = rankDefenders(state, team, threat)[0] ?? null;
      if (best !== null && best !== current) {
        // Swap only when it matters: the controlled athlete is beaten (cannot cut the run off) and
        // the candidate can, or the candidate is clearly better. Two athletes who can both defend
        // do not need swapping, which keeps control from hopping around mid-attack.
        const me = findAthlete(state, current);
        const mine = me && me.role === 'field' ? interceptCost(me, threat) : Number.POSITIVE_INFINITY;
        const theirs = interceptCost(findAthlete(state, best)!, threat);
        const timeToGoal = threat.length / threat.speed + 1e-6;
        const rescues = mine > timeToGoal && theirs <= timeToGoal;
        if (!rescues && mine - theirs < TUNING.defendMarginTicks) best = null;
      }
    } else {
      best = nearestOutfielder(state, team, null);
      if (best !== null && best !== current) {
        const toBall = (id: number) => length(sub(findAthlete(state, id)!.position, state.ball.position));
        if (toBall(current) - toBall(best) < TUNING.autoSwitchMargin) best = null;
      }
    }
  }
  if (best === null || best === current) {
    state.autoSwitch[team] = freshAutoSwitch();
    return;
  }
  const ticks = auto.candidateId === best ? auto.ticks + 1 : 1;
  const window = humanSeat && defensiveThreat(state, team) ? TUNING.defendSwitchTicks : TUNING.autoSwitchTicks;
  if (ticks >= window) {
    state.controlledId[team] = best;
    state.autoSwitch[team] = freshAutoSwitch();
  } else {
    state.autoSwitch[team] = { candidateId: best, ticks };
  }
}

/** What a defender has to stop: a run toward our goal, from `pos` along unit `dir`. */
type Threat = { pos: Vec; dir: Vec; speed: number; length: number };

/**
 * The attack the team is defending against, or null when there is none (we hold the ball, or it
 * is loose in a neutral spot): an opposing carrier running at our goal, the intended receiver of
 * an opposing pass, or a fast loose ball heading for our goal line.
 */
function defensiveThreat(state: MatchState, team: Team): Threat | null {
  const goal: Vec = { x: team === 'home' ? 0 : COURT.width, y: CENTER.y };
  const runner = (pos: Vec, velocity: Vec): Threat => {
    const to = sub(goal, pos);
    const len = Math.max(length(to), TUNING.defendSampleStep);
    const dir = length(to) > EPS ? scale(to, 1 / length(to)) : { x: team === 'home' ? -1 : 1, y: 0 };
    return { pos, dir, speed: Math.max(length(velocity), TUNING.carrierSpeed), length: len };
  };
  const carrier = findAthlete(state, state.ball.carrierId);
  if (carrier) return carrier.team !== team ? runner(carrier.position, carrier.velocity) : null;
  const receiver = findAthlete(state, state.ball.intendedReceiverId);
  if (receiver && receiver.team !== team && receiver.role === 'field') return runner(receiver.position, receiver.velocity);
  const v = state.ball.velocity;
  const speed = length(v);
  const towardGoal = team === 'home' ? -v.x : v.x;
  if (speed > TUNING.slowBallSpeed && towardGoal > 0.35 * speed) {
    const dir = scale(v, 1 / speed);
    const lineX = team === 'home' ? 0 : COURT.width;
    const len = Math.min(Math.max((lineX - state.ball.position.x) / dir.x, TUNING.defendSampleStep), 4 * COURT.width);
    return { pos: state.ball.position, dir, speed, length: len };
  }
  return null;
}

/** Ticks for `a` to reach `q`: straight run at field speed, plus recovery and the cost of turning. */
function ticksToReach(a: Athlete, q: Vec): number {
  const d = sub(q, a.position);
  const dist = length(d);
  let t = a.recoveryTicks + dist / TUNING.fieldSpeed;
  const sp = length(a.velocity);
  if (sp > 0.5 && dist > EPS) {
    // Momentum away from the target must be cancelled first (at decel per tick).
    const cos = dot(a.velocity, d) / (sp * dist);
    t += ((1 - cos) / 2) * (sp / TUNING.decel);
  }
  return t;
}

/**
 * How soon `a` can cut off the threat, in ticks (lower is better). Walks along the run toward our
 * goal; the first point the defender reaches no later than the attacker is the interception, and
 * its time is the cost. If the defender can never get there first, the cost is the attacker's time
 * to goal plus how late the defender would be at best, so the scale is continuous. This favours
 * goal-side defenders on the run line and discards ones that are near the ball but beaten.
 */
function interceptCost(a: Athlete, threat: Threat): number {
  const step = TUNING.defendSampleStep;
  const n = Math.ceil(threat.length / step);
  let lateness = Number.POSITIVE_INFINITY;
  for (let i = 0; i <= n; i += 1) {
    const s = Math.min(i * step, threat.length);
    const q = add(threat.pos, scale(threat.dir, s));
    const attackerTicks = s / threat.speed;
    const slack = ticksToReach(a, q) - attackerTicks;
    // A hair of tolerance, so last-bit float noise (mirrored runs) cannot move the interception to the next sample.
    if (slack <= 1e-6) return attackerTicks;
    lateness = Math.min(lateness, slack);
  }
  return threat.length / threat.speed + lateness;
}

/** The team's outfielders, best defender first (ties by lower ID). */
function rankDefenders(state: MatchState, team: Team, threat: Threat): number[] {
  return state.athletes
    .filter((a) => a.team === team && a.role === 'field')
    .map((a) => ({ id: a.id, cost: interceptCost(a, threat) }))
    .sort((x, y) => x.cost - y.cost || x.id - y.id)
    .map((x) => x.id);
}

/**
 * Keeper control on a human seat: the controlled keeper holds the ball for at most
 * keeperHoldTicks. When it releases (pass or clearance), is checked, loses the ball, or times out,
 * control goes back to an outfielder (the pass receiver, else the nearest to the ball) and the AI
 * keeper plan releases a ball that is still held.
 */
function updateKeeperControl(state: MatchState, team: Team): void {
  const id = state.controlledId[team];
  if (id === null) return;
  const keeper = findAthlete(state, id);
  if (!keeper || keeper.role !== 'keeper') return;
  if (state.ball.carrierId === id) {
    keeper.holdTicks -= 1;
    if (keeper.holdTicks > 0) return;
  }
  keeper.holdTicks = 0;
  const intended = findAthlete(state, state.ball.intendedReceiverId);
  const next =
    intended && intended.team === team && intended.role === 'field' ? intended.id : nearestOutfielder(state, team, null);
  if (next !== null) state.controlledId[team] = next;
  state.autoSwitch[team] = freshAutoSwitch();
}

function teamHoldsBall(state: MatchState, team: Team): boolean {
  return findAthlete(state, state.ball.carrierId)?.team === team;
}

/** A team's outfielder nearest the ball, ties by lower ID, optionally excluding one athlete. */
function nearestOutfielder(state: MatchState, team: Team, excludeId: number | null): number | null {
  let best: { id: number; dist: number } | null = null;
  for (const a of state.athletes) {
    if (a.team !== team || a.role !== 'field' || a.id === excludeId) continue;
    const dist = length(sub(a.position, state.ball.position));
    if (!best || dist < best.dist - EPS || (Math.abs(dist - best.dist) <= EPS && a.id < best.id)) {
      best = { id: a.id, dist };
    }
  }
  return best ? best.id : null;
}

/**
 * Facing snaps to the held direction (it is the aim for this tick's actions). Velocity
 * accelerates toward `move * topSpeed`, so `|move|` scales speed. Sprint raises top speed and
 * spends stamina; after exhaustion it cannot restart until `sprintRestartStamina`.
 */
function moveAthlete(state: MatchState, a: Athlete, intent: Intent, humanDriven: boolean): void {
  const move = sanitizeMove(intent.move);
  const mag = length(move);
  if (mag > EPS) a.facing = scale(move, 1 / mag);

  const base =
    a.role === 'keeper'
      ? TUNING.keeperSpeed
      : state.ball.carrierId === a.id
        ? TUNING.carrierSpeed
        : TUNING.fieldSpeed;
  const alreadySprinting = length(a.velocity) > base + EPS;
  const sprinting =
    intent.sprint === true &&
    !(humanDriven && a.role === 'keeper') && // a controlled keeper moves at keeper speed
    mag > EPS &&
    a.stamina > 0 &&
    (alreadySprinting || a.stamina >= TUNING.sprintRestartStamina);
  const desired = scale(move, base * (sprinting ? TUNING.sprintMultiplier : 1));

  const dv = sub(desired, a.velocity);
  if (humanDriven && mag > EPS && dot(desired, a.velocity) < 0) {
    // Turn-assist (human exception, like Space-without-the-ball = switch). A human-driven
    // athlete is the controlled one with no entry in the cpu map: play mode leaves it out,
    // spectate mode drives it with the AI, so spectate stays symmetric. Its reversal cancels
    // the opposing velocity at once and starts accelerating the new way, so a full reversal
    // takes the same ~8 ticks as starting from rest instead of ~15. The sideways part still
    // bleeds off at decel. Every other athlete keeps the plain physics: giving the AI the
    // assist too measurably cut goals (pro mirrors 3.4 -> 2.1) and straightened carries.
    const dir = scale(move, 1 / mag);
    const perp = sub(a.velocity, scale(dir, dot(a.velocity, dir)));
    const perpLen = length(perp);
    const keep = perpLen > TUNING.decel ? scale(perp, 1 - TUNING.decel / perpLen) : { x: 0, y: 0 };
    a.velocity = add(keep, scale(dir, Math.min(TUNING.accel, length(desired))));
  } else {
    // Releasing, or pushing against the velocity, brakes at `decel`; otherwise accelerate.
    const braking = mag <= EPS || dot(desired, a.velocity) < 0;
    const rate = braking ? TUNING.decel : TUNING.accel;
    const dl = length(dv);
    a.velocity = dl > rate ? add(a.velocity, scale(dv, rate / dl)) : desired;
  }

  if (sprinting) {
    a.stamina = Math.max(0, a.stamina - TUNING.staminaDrain);
    // Exhausted: drop to normal top speed at once so the sprint lock cannot flicker.
    const v = length(a.velocity);
    if (a.stamina === 0 && v > base) a.velocity = scale(a.velocity, base / v);
  } else {
    a.stamina = Math.min(FULL_STAMINA, a.stamina + TUNING.staminaRegen);
  }

  const next = add(a.position, a.velocity);
  const clamped = clampAthlete(a, next);
  if (clamped.x !== next.x) a.velocity = { x: 0, y: a.velocity.y };
  if (clamped.y !== next.y) a.velocity = { x: a.velocity.x, y: 0 };
  a.position = clamped;
}

function shoot(state: MatchState, a: Athlete, humanKeeper = false): void {
  const speed = a.role === 'keeper' ? TUNING.clearanceSpeed : TUNING.shotSpeed;
  let dir = a.facing;
  if (humanKeeper) {
    // A human keeper's clearance always goes upfield (never into its own net): keep at least a
    // quarter of the aim pointing at the opponent goal.
    const up = a.team === 'home' ? 1 : -1;
    const x = Math.max(dir.x * up, 0.25);
    const len = Math.sqrt(x * x + dir.y * dir.y);
    dir = { x: (up * x) / len, y: dir.y / len };
  }
  release(state, a, dir, speed, null);
  state.stats[a.team].shots += 1;
  emit(state, {
    type: 'shot',
    team: a.team,
    athleteId: a.id,
    x: a.position.x,
    y: a.position.y,
    clearance: a.role === 'keeper',
  });
}

function pass(state: MatchState, a: Athlete): void {
  const targetId = passTargetFor(state, a.id);
  const target = findAthlete(state, targetId);
  if (!target) return;
  const from = carryPoint(a);
  const d = sub(target.position, from);
  const dist = length(d);
  const dir = dist > EPS ? scale(d, 1 / dist) : a.facing;
  release(state, a, dir, TUNING.passSpeed, target.id);
  state.stats[a.team].passes += 1;
  emit(state, { type: 'pass', team: a.team, athleteId: a.id, x: a.position.x, y: a.position.y, otherId: target.id });
}

function release(state: MatchState, a: Athlete, dir: Vec, speed: number, receiverId: number | null): void {
  const ball = state.ball;
  ball.carrierId = null;
  ball.position = clampToCourt(carryPoint(a));
  ball.velocity = scale(dir, speed);
  ball.intendedReceiverId = receiverId;
  ball.pickupBlockedId = a.id;
  ball.pickupBlockedTicks = TUNING.releasePickupBlockTicks;
  a.graceTicks = 0;
}

function check(state: MatchState, checker: Athlete): void {
  const carrier = findAthlete(state, state.ball.carrierId);
  if (!carrier || carrier.team === checker.team) return;
  const d = sub(carrier.position, checker.position);
  const dist = length(d);
  if (dist > TUNING.checkRange) return;
  if (dist > EPS && dot(checker.facing, d) / dist < TUNING.checkConeCos) return;
  // A fresh pass receiver is protected: the check fails outright (no knock, no recovery for
  // the carrier, nothing counted).
  if (carrier.graceTicks > 0) return;
  if (dist > EPS && TUNING.shieldBehindCos <= 1 && dot(carrier.facing, scale(d, -1 / dist)) < -TUNING.shieldBehindCos) {
    return;
  }
  knockLoose(state, checker, carrier, d, dist);
}

/**
 * Passive collision tackle by an idle seat's controlled outfielder (rule and thresholds in TUNING,
 * tackleContactRange onward). The geometry gate differs from a check (the idle athlete cannot aim,
 * so its facing is ignored, and the carrier must be running into it); the outcome is the check's.
 */
function collisionTackle(state: MatchState, team: Team): void {
  const defender = findAthlete(state, state.controlledId[team]);
  const carrier = findAthlete(state, state.ball.carrierId);
  if (!defender || !carrier || defender.role !== 'field' || defender.recoveryTicks > 0) return;
  if (carrier.team === team || carrier.graceTicks > 0) return;
  const toDefender = sub(defender.position, carrier.position);
  const dist = length(toDefender);
  if (dist > TUNING.tackleContactRange || dist <= EPS) return;
  const rel = sub(carrier.velocity, defender.velocity);
  const closing = dot(rel, toDefender) / dist;
  if (closing < TUNING.tackleClosingSpeed || closing < TUNING.tackleApproachCos * length(rel)) return;
  if (dot(carrier.facing, toDefender) / dist < TUNING.tackleBallSideCos) return;
  knockLoose(state, defender, carrier, scale(toDefender, -1), dist);
}

/** The check outcome: `carrier` (at `d` from `checker`, `dist` = |d|) spills the ball and recovers. */
function knockLoose(state: MatchState, checker: Athlete, carrier: Athlete, d: Vec, dist: number): void {
  const dir = knockDirection(
    carrier.position,
    dist > EPS ? scale(d, 1 / dist) : checker.facing,
    checker.team,
  );
  const ball = state.ball;
  ball.carrierId = null;
  // Spawn beside the carrier so the loose ball is visible and the checker has to win it
  // rather than collecting it on the same tick.
  ball.position = clampToCourt(add(carrier.position, scale(dir, TUNING.knockOffset)));
  ball.velocity = scale(dir, TUNING.knockSpeed);
  ball.intendedReceiverId = null;
  ball.pickupBlockedId = carrier.id;
  ball.pickupBlockedTicks = TUNING.checkedPickupBlockTicks;
  carrier.recoveryTicks = TUNING.checkRecoveryTicks;
  carrier.velocity = { x: 0, y: 0 };
  state.stats[checker.team].checks += 1;
  emit(state, {
    type: 'check',
    team: checker.team,
    athleteId: checker.id,
    x: carrier.position.x,
    y: carrier.position.y,
    otherId: carrier.id,
  });
}

/**
 * A check spills the ball sideways: perpendicular to the check line, on the side facing the
 * court center (mirror-consistent tie rules below). Spilling along the check line would push a
 * keeper's ball straight into its own net whenever it is checked from upfield.
 */
function knockDirection(carrierPos: Vec, checkLine: Vec, checkerTeam: Team): Vec {
  const side = { x: -checkLine.y, y: checkLine.x };
  const toCenter = dot(side, sub(CENTER, carrierPos));
  if (Math.abs(toCenter) > EPS) return toCenter > 0 ? side : scale(side, -1);
  // Dead level with the center. Break the tie the same way on both halves of the court:
  // down the screen, or (for a vertical check line) toward the checker's attacking goal.
  if (Math.abs(side.y) > EPS) return side.y > 0 ? side : scale(side, -1);
  const attack = checkerTeam === 'home' ? 1 : -1;
  return side.x * attack > 0 ? side : scale(side, -1);
}

/** Moves the ball for one tick. Returns the team that scored, if any. */
function advanceBall(state: MatchState, ordered: readonly Athlete[], seats: Record<Team, boolean>): Team | null {
  const ball = state.ball;
  const start = { ...ball.position };

  const carrier = findAthlete(state, ball.carrierId);
  if (carrier) {
    const target = carryPoint(carrier);
    const goal = goalCrossing(start, target);
    ball.position = goal ? target : clampToCourt(target);
    ball.velocity = sub(ball.position, start);
    return goal;
  }

  const speed = length(ball.velocity);
  const path = traceLoose(start, ball.velocity);
  const contact = firstContact(state, ordered, path.segments, speed);
  if (contact) {
    collect(state, contact, seats);
    return null;
  }
  ball.position = path.end;
  const v = scale(path.velocity, TUNING.ballFriction);
  ball.velocity = length(v) < TUNING.ballStopSpeed ? { x: 0, y: 0 } : v;
  return path.goal;
}

function collect(state: MatchState, a: Athlete, seats: Record<Team, boolean>): void {
  const ball = state.ball;
  const receivedPass = ball.intendedReceiverId === a.id;
  if (receivedPass) {
    state.stats[a.team].completedPasses += 1;
    emit(state, { type: 'receive', team: a.team, athleteId: a.id, x: a.position.x, y: a.position.y });
  }
  a.graceTicks = receivedPass
    ? TUNING.firstTouchGraceTicks
    : a.role === 'field'
      ? TUNING.looseGraceTicks
      : 0;
  ball.carrierId = a.id;
  ball.position = clampToCourt(carryPoint(a));
  ball.velocity = { x: 0, y: 0 };
  ball.intendedReceiverId = null;
  if (a.role === 'field' && state.controlledId[a.team] !== null) {
    state.controlledId[a.team] = a.id;
  } else if (a.role === 'keeper' && seats[a.team] && state.controlledId[a.team] !== null) {
    // A human-side keeper with the ball becomes the controlled athlete so the player can
    // distribute it, for at most keeperHoldTicks; then control and the ball are handed back.
    state.controlledId[a.team] = a.id;
    a.holdTicks = TUNING.keeperHoldTicks;
    state.autoSwitch[a.team] = freshAutoSwitch();
  }
}

// ---------------------------------------------------------------------------
// Ball geometry

type Segment = { a: Vec; b: Vec };
type LoosePath = { segments: Segment[]; end: Vec; velocity: Vec; goal: Team | null };

const inOpening = (y: number) => y > GOAL_TOP && y < GOAL_BOTTOM;

/**
 * Sweeps a loose ball for one tick against the boards. A crossing of an end plane strictly
 * inside the opening is a goal and ends the path at the crossing point; any other impact,
 * including an exact post hit, reflects with restitution.
 */
function traceLoose(start: Vec, velocity: Vec): LoosePath {
  const segments: Segment[] = [];
  let p = { ...start };
  let v = { ...velocity };
  let remaining = 1;
  for (let i = 0; i < 4 && remaining > EPS; i += 1) {
    const target = add(p, scale(v, remaining));
    const tx =
      target.x > COURT.width ? (COURT.width - p.x) / (target.x - p.x)
      : target.x < 0 ? (0 - p.x) / (target.x - p.x)
      : Infinity;
    const ty =
      target.y > COURT.height ? (COURT.height - p.y) / (target.y - p.y)
      : target.y < 0 ? (0 - p.y) / (target.y - p.y)
      : Infinity;
    const t = Math.min(tx, ty);
    if (t === Infinity) {
      segments.push({ a: p, b: target });
      p = target;
      break;
    }
    const hit = lerp(p, target, Math.max(0, t));
    segments.push({ a: p, b: hit });
    if (tx <= ty && inOpening(hit.y)) {
      return { segments, end: target, velocity: v, goal: target.x > COURT.width ? 'home' : 'away' };
    }
    if (tx <= ty) {
      v = { x: -v.x * TUNING.boardRestitution, y: v.y };
      hit.x = target.x > COURT.width ? COURT.width : 0;
    }
    if (ty <= tx) {
      v = { x: v.x, y: -v.y * TUNING.boardRestitution };
      hit.y = target.y > COURT.height ? COURT.height : 0;
    }
    remaining *= 1 - Math.max(0, t);
    p = hit;
  }
  return { segments, end: clampToCourt(p), velocity: v, goal: null };
}

/** Goal for a carried ball moving from a to b: crossing an end plane inside the opening. */
function goalCrossing(a: Vec, b: Vec): Team | null {
  if (b.x > COURT.width && a.x <= COURT.width) {
    const y = lerp(a, b, (COURT.width - a.x) / (b.x - a.x)).y;
    return inOpening(y) ? 'home' : null;
  }
  if (b.x < 0 && a.x >= 0) {
    const y = lerp(a, b, (0 - a.x) / (b.x - a.x)).y;
    return inOpening(y) ? 'away' : null;
  }
  return null;
}

/** Earliest eligible athlete touching the swept path; ties by stable ID. */
function firstContact(
  state: MatchState,
  ordered: readonly Athlete[],
  segments: readonly Segment[],
  speed: number,
): Athlete | null {
  const ball = state.ball;
  const slow = speed <= TUNING.slowBallSpeed;
  for (const seg of segments) {
    let best: { a: Athlete; t: number } | null = null;
    for (const a of ordered) {
      if (a.recoveryTicks > 0) continue;
      if (a.id === ball.pickupBlockedId && ball.pickupBlockedTicks > 0) continue;
      const radius =
        a.id === ball.intendedReceiverId ? TUNING.receiveRadius
        : slow ? TUNING.pickupRadius
        : a.role === 'keeper' ? TUNING.keeperInterceptRadius + KEEPER_REACH_BONUS[state.difficulty[a.team]]
        : TUNING.interceptRadius;
      const t = entryParam(seg, a.position, radius);
      if (t !== null && (!best || t < best.t - EPS)) best = { a, t };
    }
    if (best) return best.a;
  }
  return null;
}

/** Smallest t in [0, 1] where the segment enters the circle, or null. */
function entryParam(seg: Segment, center: Vec, radius: number): number | null {
  const d = sub(seg.b, seg.a);
  const f = sub(seg.a, center);
  const c = dot(f, f) - radius * radius;
  if (c <= 0) return 0;
  const a = dot(d, d);
  if (a < EPS) return null;
  const b = 2 * dot(f, d);
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  return t >= 0 && t <= 1 ? t : null;
}

// ---------------------------------------------------------------------------
// Helpers

function findAthlete(state: MatchState, id: number | null): Athlete | null {
  if (id === null) return null;
  return state.athletes.find((a) => a.id === id) ?? null;
}

function carryPoint(a: Athlete): Vec {
  return add(a.position, scale(a.facing, TUNING.carryOffset));
}

function clampAthlete(a: Athlete, p: Vec): Vec {
  const r = TUNING.athleteRadius;
  if (a.role === 'keeper') {
    const depth = TUNING.keeperBoxDepth;
    const minX = a.team === 'home' ? r : COURT.width - depth;
    const maxX = a.team === 'home' ? depth : COURT.width - r;
    return {
      x: clamp(p.x, minX, maxX),
      y: clamp(p.y, GOAL_TOP - TUNING.keeperBoxMargin, GOAL_BOTTOM + TUNING.keeperBoxMargin),
    };
  }
  return { x: clamp(p.x, r, COURT.width - r), y: clamp(p.y, r, COURT.height - r) };
}

function clampToCourt(p: Vec): Vec {
  return { x: clamp(p.x, 0, COURT.width), y: clamp(p.y, 0, COURT.height) };
}

/** Fully neutral human input: no direction, no action, no sprint (the relay's NEUTRAL_CODE). */
function isNeutral(i: Intent): boolean {
  return i.action === undefined && i.sprint !== true && length(sanitizeMove(i.move)) <= EPS;
}

function sanitizeMove(m: Vec): Vec {
  if (!Number.isFinite(m.x) || !Number.isFinite(m.y)) return { x: 0, y: 0 };
  const l = length(m);
  if (l < EPS) return { x: 0, y: 0 };
  return l > 1 ? scale(m, 1 / l) : { x: m.x, y: m.y };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const add = (a: Vec, b: Vec): Vec => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: Vec, b: Vec): Vec => ({ x: a.x - b.x, y: a.y - b.y });
const scale = (a: Vec, k: number): Vec => ({ x: a.x * k, y: a.y * k });
const dot = (a: Vec, b: Vec) => a.x * b.x + a.y * b.y;
/** Math.sqrt is correctly rounded on every engine; Math.hypot is not, which would desync online play. */
const length = (a: Vec) => Math.sqrt(a.x * a.x + a.y * a.y);
const lerp = (a: Vec, b: Vec, t: number): Vec => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
