// Shared contract for every lane. Owned by the lead; coordinate changes through the lead.
//
// All state passed to AI and rendering is read-only, including nested fields.
// Only the simulation (src/game/match.ts) mutates MatchState.
//
// Coordinates: logical units, origin top-left, court 960 x 540 (see COURT in config.ts).
// Velocities: logical units per simulation tick (60 ticks per second).

export type Vec = { x: number; y: number };

/** Home is the human side and attacks right (scores at x = COURT.width). Away attacks left. */
export type Team = 'home' | 'away';

/**
 * Simultaneous presses resolve switch > shootOrCheck > pass; only one is sent per tick.
 * Context rules (simulation, human control only):
 * - `pass` from the controlled athlete while it is NOT carrying is a switch request
 *   (Space = pass when carrying / switch when not).
 * - `shootOrCheck` shoots when carrying, checks when not (J; E / Enter are hidden aliases).
 * - Aim for pass and shot = `move` direction held on the press tick; zero move falls back
 *   to `facing`. The pass target is picked inside a cone around that aim, and
 *   `passTargetId` previews exactly that target.
 */
export type Action = 'switch' | 'shootOrCheck' | 'pass';

/**
 * `move` has length 0..1: a unit vector at full effort, shorter to move slower (AI speed
 * scaling). `action` is an edge (one press), never a held state. `sprint` is held state.
 */
export type Intent = { move: Vec; action?: Action; sprint?: boolean };

/** AI skill tiers, weakest first. Strength must be monotonic in this order. */
export type Difficulty = 'rookie' | 'amateur' | 'pro' | 'allstar' | 'legend';

/**
 * Tactical personality of an AI side, layered on the difficulty level (docs/ai-styles.md).
 * `standard` is the original behaviour; `attacking` is the internal attacking-monster style.
 */
export type AiStyle = 'standard' | 'attacking';

/**
 * Tunable knobs for the single AI policy (Worker B implements; values in config.ts).
 * Every field moves monotonically from rookie to legend.
 */
export type AiProfile = {
  /** Ticks an AI athlete holds a decision before re-planning (reaction delay). Lower = sharper. */
  reactionTicks: number;
  /** An athlete may request a check at most once per this many ticks. Lower = more checks. */
  checkCadenceTicks: number;
  /** Max random angular error (radians) applied to shot and pass aim. Lower = more accurate. */
  aimErrorRad: number;
  /** Scales the AI move vector length (0..1]. 1 = full athlete speed. */
  speedScale: number;
  /** 0..1: how readily a second defender joins the press and how high the block sits. */
  pressAggression: number;
  /** Shoot when this close (units) to the opposing goal center. */
  shotRange: number;
  /** 0..1: likelihood of passing out of pressure instead of dribbling. */
  passWillingness: number;
  /** 0..1: keeper positioning accuracy, rush timing and clearance quality. */
  keeperSkill: number;
  /** 0..1: how often the AI sprints when chasing or breaking (spends stamina). */
  sprintUse: number;
  /** 0..1: chance per decision to hesitate (idle one reaction window). */
  mistakeRate: number;
  /**
   * 0.2..1: build-out intelligence. Scales how strictly own-half passes and keeper outlets
   * require the receiver to be clear at ARRIVAL (lower = looser gate), and how often a
   * pressured receiver plays first-time or turns away instead of dribbling into the press.
   */
  buildUpIQ: number;
  /**
   * 0.2..1: attacking variety. Scales support runs (short 'show' option, far-post runner)
   * and shot-side variety; phase 2 adds lanes, switches and cut-backs on the same knob.
   */
  attackVariety: number;
};

/** Everything needed to build a reproducible match. */
export type MatchSetup = {
  preset: MatchPreset;
  /** Teams that get a human control slot. Default `['home']` (solo); online play is both. */
  humans?: readonly Team[];
  /** Home difficulty only drives the home side in spectate (AI-vs-AI) mode. */
  difficulty: Record<Team, Difficulty>;
  /** AI style per side. Optional; default `standard` for both (and then not stored in the state). */
  aiStyle?: Record<Team, AiStyle>;
  /** Seed for all match randomness (AI noise). Same setup + same intents = same match. */
  seed: number;
};

/** Per-team counters maintained by the simulation (Worker A). */
export type TeamStats = {
  /** shootOrCheck releases by a carrier (includes keeper clearances). */
  shots: number;
  /** Pass releases. */
  passes: number;
  /** Passes collected by their intended receiver. */
  completedPasses: number;
  /** Checks that knocked a carrier off the ball. */
  checks: number;
  /** Ticks in playing phase with a carrier on this team. */
  possessionTicks: number;
};

export type MatchStats = {
  home: TeamStats;
  away: TeamStats;
  /** Ticks in playing phase with no carrier. */
  looseTicks: number;
};

export type MatchPreset = {
  id: string;
  home: { name: string; color: string };
  away: { name: string; color: string };
  awayStyle: 'press' | 'compact';
};

export type Athlete = {
  /** Globally unique and stable for the whole match. */
  id: number;
  team: Team;
  role: 'field' | 'keeper';
  position: Vec;
  /** Unit vector. Shots and passes follow facing. */
  facing: Vec;
  /** Kickoff slot. */
  spawn: Vec;
  /** Ticks of post-check recovery remaining; 0 when free. */
  recoveryTicks: number;
  /**
   * First-touch grace: ticks remaining during which this athlete cannot be checked.
   * Set to FIRST_TOUCH_GRACE_TICKS when the athlete collects a pass as its intended receiver
   * (not on loose-ball collects); counts down each playing tick; 0 when unprotected.
   */
  graceTicks: number;
  /**
   * Keeper control: ticks left on a human-controlled keeper's hold of the ball. Set when a
   * human-side keeper gains possession, counts down while it holds, 0 otherwise. At 0 control
   * returns to an outfielder and the AI keeper plan releases the ball.
   */
  holdTicks: number;
  /** Current velocity (units/tick); acceleration and deceleration act on it. */
  velocity: Vec;
  /** Sprint stamina 0..1. Sprinting drains it, resting refills it. */
  stamina: number;
};

export type Ball = {
  position: Vec;
  velocity: Vec;
  carrierId: number | null;
  intendedReceiverId: number | null;
  pickupBlockedId: number | null;
  pickupBlockedTicks: number;
};

/** Per-team auto-switch bookkeeping (see MatchState.autoSwitch). */
export type AutoSwitchState = { candidateId: number | null; ticks: number; manualHoldTicks?: number };

/**
 * Tick-tagged simulation event for presentation cues (goal banner, kickoff, sounds). Events live
 * in `MatchState.events` (bounded: only the last EVENT_WINDOW_TICKS ticks are kept) and are
 * excluded from `hashMatchState`, so a cue-log difference can never desync a match. Because they
 * are part of the state, a rollback save point carries its own events and re-simulating a tick
 * reproduces that tick's events exactly. Read them with `eventsBetween`; show a cue only for ticks
 * up to the confirmed tick. `tick` is `state.tick` of the step that produced the event.
 */
export type MatchEvent = {
  tick: number;
  type: 'goal' | 'shot' | 'pass' | 'receive' | 'check' | 'kickoff' | 'fullTime';
  /** Acting team: scorer, shooter, passer, receiver, checker. null for kickoff and fullTime. */
  team: Team | null;
  /** goal: carrier on a carried goal (else null). shot/pass: the shooter or passer. receive: the
   * receiver. check: the checker. */
  athleteId: number | null;
  /** Where it happened: ball (goal), the acting athlete, the victim (check), center (kickoff). */
  x: number;
  y: number;
  /** pass: the intended receiver. check: the athlete knocked off the ball. */
  otherId?: number;
  /** goal and fullTime: the score after the event. */
  score?: Record<Team, number>;
  /** shot: true for a keeper clearance. */
  clearance?: boolean;
};

/** Human intents for one tick. A team with no entry (or no human slot) has no human input. */
export type HumanIntents = Partial<Record<Team, Intent>>;

export type MatchState = {
  preset: MatchPreset;
  /** Pure match play. UI screens and pause belong to the browser driver. */
  phase: 'playing' | 'goal' | 'finished';
  ticksRemaining: number;
  stoppageTicks: number;
  score: Record<Team, number>;
  lastScoringTeam: Team | null;
  athletes: readonly Athlete[];
  /**
   * The outfielder each team's human currently controls; null = no human on that team (all of
   * its athletes are AI-driven). Solo play is `{ home: <id>, away: null }`; online play has both.
   * In AI-vs-AI (spectate) the home slot stays set but its athlete is driven by the AI.
   */
  controlledId: Record<Team, number | null>;
  /** Per team: teammate the pass rule would pick right now (preview == execution); null if none. */
  passTargetId: Record<Team, number | null>;
  ball: Ball;
  /** Difficulty per side (see MatchSetup). */
  difficulty: Record<Team, Difficulty>;
  /** AI style per side (see MatchSetup). Present only when a side is not `standard`, so default hashes are unchanged. */
  aiStyle?: Record<Team, AiStyle>;
  /** Match seed (see MatchSetup). */
  seed: number;
  /** Total stepMatch calls in playing or goal phase; monotonic, use as a noise key. */
  tick: number;
  /**
   * Auto-switch hysteresis: candidate home athlete and how long it has stayed best.
   * `manualHoldTicks`: grace after an accepted manual switch during which auto-switch is
   * suppressed (counts down to 0; absent = 0).
   */
  autoSwitch: Record<Team, AutoSwitchState>;
  /**
   * Per team: consecutive playing ticks of fully neutral input on a human seat, capped at
   * TUNING.idleSeatTicks (reached = idle seat: no auto-switch, passive collision tackle). 0 for a
   * seat without a human or driven by the AI.
   */
  idleTicks: Record<Team, number>;
  stats: MatchStats;
  /** Recent tick-tagged events (see MatchEvent); not part of hashMatchState. */
  events: MatchEvent[];
};

/** Deep read-only view for AI and rendering. */
export type DeepReadonly<T> = T extends (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

export type MatchSnapshot = DeepReadonly<MatchState>;

// ---- Presentation contract (Worker C implements, lead drives) ----

/** Which UI screen the browser driver is showing. Independent from MatchState.phase. */
export type Screen = 'landing' | 'match' | 'paused' | 'result';

/** Play = human vs AI. Spectate = AI vs AI, no human input. */
export type SessionMode = 'play' | 'spectate';
export type SpectateSpeed = 1 | 2 | 4 | 8;

/** Extra driver context for the HTML layer. */
/** Why the match is paused: the player asked (Esc / P) or the window lost focus or hid. */
export type PauseReason = 'user' | 'blur';

export type ScreenContext = {
  mode: SessionMode;
  /** Simulation speed multiplier (always 1 in play mode). */
  speed: SpectateSpeed;
  /** Difficulty picked on the landing screen (opponent level in play mode). */
  difficulty: Difficulty;
  /** Set while screen === 'paused'. */
  pauseReason?: PauseReason;
  /** Spectate debug overlay is on (toggle key O; spectate only). */
  debugOverlay?: boolean;
  /** Online play: no pause (hide the Esc/P hint) and no Play Again; the Play Online overlay owns those screens. */
  online?: boolean;
  /** Your seat when it is 'away': the HUD shows YOU on the left (the court is drawn mirrored). Online only. */
  viewSide?: Team;
};

export interface ScreenActions {
  /** Start Match and Play Again both call start with the landing-screen difficulty. */
  start(options?: { difficulty?: Difficulty }): void;
  resume(): void;
  /** Watch AI vs AI. Missing sides default to the current landing difficulty. */
  watch(options?: { home?: Difficulty; away?: Difficulty }): void;
  /**
   * Pause menu: start a fresh match in the same mode with the same levels and a new seed.
   * Valid while paused (and on the result screen).
   */
  restart(): void;
  /** Pause menu / result: abandon the match and return to the landing screen (setup). */
  setup(): void;
  /** Landing 'Play Online' button (shown only when provided). */
  playOnline?(): void;
}

export interface ScreenView {
  render(screen: Screen, state: Readonly<MatchState> | null, context?: ScreenContext): void;
  destroy(): void;
}

/**
 * Positions at the previous fixed tick, for render interpolation. The driver resets it to
 * the current positions on start and kickoff so teleports never smear.
 */
export type TickPositions = {
  athletes: ReadonlyMap<number, Vec>;
  ball: Vec;
};

/**
 * alpha in [0, 1): fraction of a tick elapsed since `prev`; draw lerp(prev, state, alpha).
 * `spectate`: AI-vs-AI; the court hides the human control ring and pass-target marker.
 * `debug`: spectate debug overlay (carrier path trail, pass lane to the intended receiver,
 * check-reach circles). Off by default; the court keeps its own trail history.
 */
export type RenderFrame = {
  alpha: number;
  prev: TickPositions;
  spectate?: boolean;
  debug?: boolean;
  /** Rollback netcode only. Absent (the default) = render exactly the state. */
  smoothing?: RenderSmoothing;
  /** Online play: whose control ring / pass target / sprint cue to draw (the local seat). Default home. */
  localSide?: Team;
};

/**
 * Visual smoothing for a rollback client (presentation only). `carriedBall`: draw the carried
 * ball at the carrier's displayed position plus an eased carry direction. `athleteBlendTicks`:
 * ticks over which a corrected athlete position is blended to the truth (about 6).
 */
export type RenderSmoothing = { carriedBall: boolean; athleteBlendTicks: number };

export interface CourtView {
  render(state: Readonly<MatchState>, frame?: RenderFrame): void;
  destroy(): void;
}
