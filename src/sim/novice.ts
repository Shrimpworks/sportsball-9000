// Novice-human stand-in for the batch sim (Worker D). See docs/novice-baseline.md.
//
// A deterministic bot that plays the HOME human seat through the same Intent a keyboard produces
// (8-way quantized direction held for 100-400 ms, action taps and perception delayed by a reaction
// lag, sprint as a plain boolean), so the sim sees exactly what it sees in solo play: the bot's
// athlete is a human seat (no cpu entry), the other four home athletes are the AI at
// TEAMMATE_DIFFICULTY, and the away team is the level under test. It is a RELATIVE yardstick for
// "how hard is level X for a new player", not a model of any real person; the owner's playtests
// decide. The bot only reads MatchState and never touches src/game behaviour.

import { buildCpuIntents } from '../game/ai';
import { COURT, DIFFICULTIES, DIFFICULTY_PROFILES, GOAL_BOTTOM, GOAL_LINE_X, GOAL_TOP, MATCH_TICKS, PRESETS } from '../game/config';
import { createMatch, stepMatch, TUNING } from '../game/match';
import { createRng, randomSeed } from '../game/rng';
import type { AiProfile, Athlete, Difficulty, Intent, MatchPreset, MatchState, Vec } from '../game/types';

// ---------------------------------------------------------------------------
// Skill presets

export const NOVICE_SKILLS = ['novice', 'regular'] as const;
export type NoviceSkillId = (typeof NOVICE_SKILLS)[number];

export type NoviceSkill = {
  id: NoviceSkillId;
  /** Ticks between seeing something and acting on it (ball position, action taps). */
  reactionTicks: number;
  /** Random extra reaction ticks per action tap (0..jitter). */
  reactionJitter: number;
  /** A chosen direction is held for a random number of ticks in [holdMin, holdMax]. */
  holdMin: number;
  holdMax: number;
  /** Max random angular error (radians) when steering toward a target, before 8-way quantizing. */
  aimError: number;
  /** Ticks of ball velocity the chaser leads a loose ball by (0 = runs at where the ball WAS). */
  leadTicks: number;
  /** Shoot only inside this distance of the goal centre. */
  shootRange: number;
  /** Shoot only when facing within this angle (radians) of the goal centre. */
  shootTolerance: number;
  /** Chance per decision to try a pass while carrying (passes scale up under pressure for 'regular'). */
  passChance: number;
  /** 'nearest' = turn toward the nearest teammate; 'forward' = best open teammate ahead. */
  passTarget: 'nearest' | 'forward';
  /** Chance per tick of a check while an opponent carrier is in range (rate limited by a cooldown). */
  checkChancePerTick: number;
  /** Sprint style: 'erratic' = random bursts; 'smart' = long runs with stamina left. */
  sprint: 'erratic' | 'smart';
  /** Chance per decision of an erratic sprint burst. */
  sprintChance: number;
  /** Chance per decision to request a manual switch when a teammate is clearly closer to the ball. */
  switchChance: number;
  /** Supports a teammate's carry with a forward run instead of chasing the ball. */
  supportRuns: boolean;
};

export const NOVICE_PRESETS: Readonly<Record<NoviceSkillId, NoviceSkill>> = {
  // First-time player: ~250 ms reactions, chases where the ball was, runs through it, shoots from
  // anywhere roughly toward goal, passes rarely (to whoever is nearest), almost never checks, wastes stamina.
  novice: {
    id: 'novice',
    reactionTicks: 15,
    reactionJitter: 10,
    holdMin: 10,
    holdMax: 24,
    aimError: 0.45,
    leadTicks: 0,
    shootRange: 250,
    shootTolerance: 0.6,
    passChance: 0.06,
    passTarget: 'nearest',
    checkChancePerTick: 0.012,
    sprint: 'erratic',
    sprintChance: 0.12,
    switchChance: 0.02,
    supportRuns: false,
  },
  // Casual player: ~120 ms reactions, leads the ball, passes forward to an open mate, checks, uses sprint.
  regular: {
    id: 'regular',
    reactionTicks: 7,
    reactionJitter: 4,
    holdMin: 6,
    holdMax: 16,
    aimError: 0.18,
    leadTicks: 8,
    shootRange: 300,
    shootTolerance: 0.35,
    passChance: 0.3,
    passTarget: 'forward',
    checkChancePerTick: 0.07,
    sprint: 'smart',
    sprintChance: 0,
    switchChance: 0.3,
    supportRuns: true,
  },
};

// ---------------------------------------------------------------------------
// Bot

const IDLE: Intent = { move: { x: 0, y: 0 } };
/** All keys up. */
const RELEASED: Intent = { move: { x: 0, y: 0 }, sprint: false };
const HISTORY = 40;
const CHECK_COOLDOWN = 40;
const ACTION_COOLDOWN = 24;
const SWITCH_COOLDOWN = TUNING.manualSwitchHoldTicks;
const CHECK_REACH = TUNING.checkRange;
const TWO_PI = Math.PI * 2;
const GOAL_CENTER_Y = COURT.height / 2;

const DIR8: readonly Vec[] = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
  const a = (i * Math.PI) / 4;
  return { x: Math.round(Math.cos(a) * 1000) / 1000, y: Math.round(Math.sin(a) * 1000) / 1000 };
});

/** The eight keyboard directions (WASD combinations), as unit vectors; diagonals are normalized. */
export const KEYBOARD_DIRECTIONS: readonly Vec[] = DIR8;

/** Nearest of the 8 keyboard directions to an angle (radians). */
function quantize8(angle: number): Vec {
  const idx = ((Math.round(angle / (Math.PI / 4)) % 8) + 8) % 8;
  return DIR8[idx]!;
}

const dist = (a: Vec, b: Vec): number => Math.hypot(a.x - b.x, a.y - b.y);
const angleBetween = (a: number, b: number): number => {
  let d = (a - b) % TWO_PI;
  if (d > Math.PI) d -= TWO_PI;
  if (d < -Math.PI) d += TWO_PI;
  return Math.abs(d);
};

type Pending = { at: number; action: NonNullable<Intent['action']> };
type Hist = { x: number; y: number; vx: number; vy: number };

export class NoviceBot {
  private readonly rnd: () => number;
  private readonly hist: Hist[] = [];
  private pending: Pending[] = [];
  private tick = 0;
  private nextDecision = 0;
  private held: Vec = { x: 0, y: 0 };
  private sprinting = false;
  private cooldownUntil = { check: 0, action: 0, switch: 0 };

  constructor(
    readonly skill: NoviceSkill,
    seed: number,
  ) {
    this.rnd = createRng((seed ^ (skill.id === 'novice' ? 0x4e4f56 : 0x524547)) >>> 0);
  }

  /** The intent for this tick. Call once per simulation tick, before stepMatch. */
  intent(state: Readonly<MatchState>): Intent {
    this.tick += 1;
    const ball = state.ball;
    this.hist.push({ x: ball.position.x, y: ball.position.y, vx: ball.velocity.x, vy: ball.velocity.y });
    if (this.hist.length > HISTORY) this.hist.shift();
    if (state.phase !== 'playing') {
      // Stoppage: keys are let go, a queued tap is lost.
      this.pending = [];
      this.held = { x: 0, y: 0 };
      this.sprinting = false;
      this.nextDecision = this.tick;
      return RELEASED;
    }
    const id = state.controlledId.home;
    const me = id === null ? undefined : state.athletes.find((a) => a.id === id);
    if (!me) return RELEASED;

    if (this.tick >= this.nextDecision) this.decide(state, me);

    let action: Intent['action'];
    const due = this.pending.findIndex((p) => p.at <= this.tick);
    if (due >= 0) {
      const p = this.pending.splice(due, 1)[0]!;
      // A pass tap without the ball would be a switch request: a late tap after losing it is dropped.
      if (p.action !== 'pass' || state.ball.carrierId === me.id) action = p.action;
    }
    const out: Intent = { move: this.held, sprint: this.sprinting };
    if (action) out.action = action;
    return out;
  }

  private lagged(): Hist {
    const lag = Math.min(this.skill.reactionTicks, this.hist.length - 1);
    return this.hist[this.hist.length - 1 - lag]!;
  }

  private schedule(action: NonNullable<Intent['action']>, extra = 0): void {
    if (this.pending.some((p) => p.action === action)) return;
    const s = this.skill;
    const at = this.tick + s.reactionTicks + extra + Math.floor(this.rnd() * (s.reactionJitter + 1));
    this.pending.push({ at, action });
  }

  private steer(from: Vec, to: Vec, error: number): Vec {
    const angle = Math.atan2(to.y - from.y, to.x - from.x) + (this.rnd() * 2 - 1) * error;
    return quantize8(angle);
  }

  private decide(state: Readonly<MatchState>, me: Athlete): void {
    const s = this.skill;
    const hold = s.holdMin + Math.floor(this.rnd() * (s.holdMax - s.holdMin + 1));
    this.nextDecision = this.tick + hold;
    const goal: Vec = { x: GOAL_LINE_X.home, y: GOAL_CENTER_Y + (this.rnd() - 0.5) * (GOAL_BOTTOM - GOAL_TOP) * 0.6 };
    const carrier = state.ball.carrierId === null ? null : (state.athletes.find((a) => a.id === state.ball.carrierId) ?? null);
    const lag = this.lagged();
    const seen: Vec = { x: lag.x + lag.vx * s.leadTicks, y: lag.y + lag.vy * s.leadTicks };
    const mates = state.athletes.filter((a) => a.team === 'home' && a.role === 'field' && a.id !== me.id);
    const opponents = state.athletes.filter((a) => a.team === 'away');
    let target: Vec = seen;
    let error = s.aimError;
    let wantSprint = false;

    if (carrier?.id === me.id) {
      // --- I have the ball.
      target = goal;
      if (me.role === 'keeper') {
        target = { x: me.position.x + 100, y: me.position.y };
        this.schedule('shootOrCheck'); // clear it upfield
      } else {
        const pressure = Math.min(...opponents.map((o) => dist(o.position, me.position)));
        const passChance = s.passTarget === 'forward' ? s.passChance * (pressure < 70 ? 1.6 : 0.5) : s.passChance;
        if (this.tick >= this.cooldownUntil.action && this.rnd() < passChance) {
          const mate = this.passMate(me, mates, opponents);
          if (mate) {
            target = mate.position;
            error = s.aimError * 0.5;
            // Turn first (this hold), tap near its end so facing has caught up.
            this.schedule('pass', Math.floor(hold * 0.6));
            this.cooldownUntil.action = this.tick + ACTION_COOLDOWN;
          }
        }
        wantSprint = s.sprint === 'smart' ? me.stamina > 0.25 : this.rnd() < s.sprintChance;
      }
    } else if (carrier && carrier.team === 'home') {
      // --- A teammate has the ball.
      if (s.supportRuns) {
        const side = me.position.y < carrier.position.y ? -1 : 1;
        target = { x: Math.min(carrier.position.x + 130, COURT.width - 60), y: Math.min(COURT.height - 60, Math.max(60, carrier.position.y + side * 110)) };
        wantSprint = dist(me.position, target) > 90 && me.stamina > 0.3;
      } else {
        wantSprint = this.rnd() < s.sprintChance;
      }
    } else {
      // --- Loose ball or an opponent has it: run at where the ball was last seen.
      target = carrier ? { x: lag.x, y: lag.y } : seen;
      if (s.sprint === 'smart') wantSprint = dist(me.position, target) > 70 && me.stamina > 0.3;
      else wantSprint = this.rnd() < s.sprintChance;
      this.maybeSwitch(state, me, mates);
    }

    this.held = this.steer(me.position, target, error);
    this.sprinting = wantSprint;
    this.maybeShoot(me, carrier);
    this.maybeCheck(me, carrier);
  }

  private passMate(me: Athlete, mates: readonly Athlete[], opponents: readonly Athlete[]): Athlete | null {
    if (mates.length === 0) return null;
    if (this.skill.passTarget === 'nearest') {
      return mates.reduce((best, m) => (dist(m.position, me.position) < dist(best.position, me.position) ? m : best));
    }
    // forward: ahead of me (toward the opponent goal), closer than 320, with an open lane; best = most advanced.
    let best: Athlete | null = null;
    let bestScore = -Infinity;
    for (const m of mates) {
      const d = dist(m.position, me.position);
      if (d < 50 || d > 320 || m.position.x < me.position.x - 30) continue;
      const near = Math.min(...opponents.map((o) => dist(o.position, m.position)));
      if (near < 50) continue;
      const score = m.position.x - me.position.x + near * 0.5;
      if (score > bestScore) {
        bestScore = score;
        best = m;
      }
    }
    return best;
  }

  private maybeSwitch(state: Readonly<MatchState>, me: Athlete, mates: readonly Athlete[]): void {
    if (this.tick < this.cooldownUntil.switch || this.rnd() >= this.skill.switchChance) return;
    const myD = dist(me.position, state.ball.position);
    const better = mates.some((m) => dist(m.position, state.ball.position) < myD - 40);
    if (myD > 150 && better) {
      this.schedule('switch');
      this.cooldownUntil.switch = this.tick + SWITCH_COOLDOWN;
    }
  }

  /** Shoot when carrying, close enough and roughly facing the goal; the tap is delayed by the reaction lag. */
  private maybeShoot(me: Athlete, carrier: Athlete | null): void {
    if (carrier?.id !== me.id || me.role === 'keeper' || this.tick < this.cooldownUntil.action) return;
    const g: Vec = { x: GOAL_LINE_X.home, y: GOAL_CENTER_Y };
    const d = dist(me.position, g);
    if (d > this.skill.shootRange) return;
    const heading = Math.atan2(this.held.y, this.held.x);
    if (this.held.x === 0 && this.held.y === 0) return;
    if (angleBetween(heading, Math.atan2(g.y - me.position.y, g.x - me.position.x)) > this.skill.shootTolerance) return;
    this.schedule('shootOrCheck');
    this.cooldownUntil.action = this.tick + ACTION_COOLDOWN;
  }

  /** Rarely check an opponent carrier in reach. Evaluated per decision window with a per-tick chance. */
  private maybeCheck(me: Athlete, carrier: Athlete | null): void {
    if (!carrier || carrier.team !== 'away' || this.tick < this.cooldownUntil.check) return;
    if (dist(me.position, carrier.position) > CHECK_REACH * 1.2) return;
    // Per-tick chance compounded over the hold the bot is committed to.
    const p = 1 - Math.pow(1 - this.skill.checkChancePerTick, this.skill.holdMin);
    if (this.rnd() < p) {
      this.schedule('shootOrCheck');
      this.cooldownUntil.check = this.tick + CHECK_COOLDOWN;
    }
  }
}

// ---------------------------------------------------------------------------
// Match runner

/**
 * Reference drivers that bracket the yardstick: `idle` = the human seat does nothing (floor: only the
 * 4 AI teammates play), `ai` = the AI drives the human seat too (ceiling of a perfectly cooperative human).
 */
export const REFERENCE_DRIVERS = ['idle', 'ai'] as const;
export type ReferenceId = (typeof REFERENCE_DRIVERS)[number];
export type DriverId = NoviceSkillId | ReferenceId;

export type NoviceSetup = {
  preset: MatchPreset;
  /** The AI level under test (away team). */
  level: Difficulty;
  seed: number;
  skill: DriverId;
  /** Overrides merged over DIFFICULTY_PROFILES[level] for the away team (tuning experiments). */
  profileOverride?: Partial<AiProfile>;
};

export type NoviceMatch = {
  setup: NoviceSetup;
  goalsFor: number;
  goalsAgainst: number;
  shots: number;
  shotsAgainst: number;
  passes: number;
  checks: number;
  possessionTicks: number;
  oppPossessionTicks: number;
  /** What the human seat itself did (all athletes it controlled during the match). */
  bot: { shots: number; passes: number; checks: number; carryTicks: number; playingTicks: number };
  ticks: number;
};

const MAX_STEPS = MATCH_TICKS * 4;

/** One solo-style match: the bot is the home human, home teammates and the away team are the AI. */
export function runNoviceMatch(setup: NoviceSetup): NoviceMatch {
  const state = createMatch(setup.preset, { difficulty: { home: 'pro', away: setup.level }, seed: setup.seed });
  const driver = setup.skill;
  const bot = driver === 'idle' || driver === 'ai' ? null : new NoviceBot(NOVICE_PRESETS[driver], setup.seed);
  const profiles = setup.profileOverride
    ? { away: { ...DIFFICULTY_PROFILES[setup.level], ...setup.profileOverride } }
    : undefined;
  const own = { shots: 0, passes: 0, checks: 0, carryTicks: 0, playingTicks: 0 };
  let ticks = 0;
  while (state.phase !== 'finished' && ticks < MAX_STEPS) {
    const ctl = state.controlledId.home;
    const playing = state.phase === 'playing';
    let human: Intent;
    let cpu: ReadonlyMap<number, Intent>;
    if (driver === 'ai') {
      cpu = buildCpuIntents(state, { ...(profiles ? { profiles } : {}), controlHome: true });
      human = cpu.get(ctl ?? -1) ?? IDLE;
    } else {
      // Solo play: AI for every athlete except the controlled home one (default humans: ['home']).
      cpu = buildCpuIntents(state, profiles ? { profiles } : {});
      human = bot ? bot.intent(state) : IDLE;
    }
    const before = { ...state.stats.home };
    const carrying = playing && ctl !== null && state.ball.carrierId === ctl;
    stepMatch(state, human, cpu);
    ticks += 1;
    if (playing) own.playingTicks += 1;
    if (carrying) own.carryTicks += 1;
    if (bot && human.action) {
      const after = state.stats.home;
      if (human.action === 'shootOrCheck') {
        if (after.shots > before.shots) own.shots += 1;
        else if (after.checks > before.checks) own.checks += 1;
      } else if (human.action === 'pass' && after.passes > before.passes) own.passes += 1;
    }
  }
  const h = state.stats.home;
  const a = state.stats.away;
  return {
    setup,
    goalsFor: state.score.home,
    goalsAgainst: state.score.away,
    shots: h.shots,
    shotsAgainst: a.shots,
    passes: h.passes,
    checks: h.checks,
    possessionTicks: h.possessionTicks,
    oppPossessionTicks: a.possessionTicks,
    bot: own,
    ticks,
  };
}

// ---------------------------------------------------------------------------
// Batch + aggregation

export type NoviceBatchOptions = {
  levels?: readonly Difficulty[];
  skills?: readonly DriverId[];
  presets?: readonly MatchPreset[];
  /** Seeds per (level, skill, preset). */
  seeds?: number;
  baseSeed?: number;
  profileTable?: Partial<Record<Difficulty, Partial<AiProfile>>>;
  onMatch?: (done: number, total: number) => void;
};

export function runNoviceBatch(opts: NoviceBatchOptions = {}): NoviceMatch[] {
  const levels = opts.levels ?? DIFFICULTIES;
  const skills = opts.skills ?? NOVICE_SKILLS;
  const presets = opts.presets ?? PRESETS;
  const rng = createRng(opts.baseSeed ?? 1);
  const seeds = Array.from({ length: opts.seeds ?? 30 }, () => randomSeed(rng));
  const total = levels.length * skills.length * presets.length * seeds.length;
  const out: NoviceMatch[] = [];
  for (const level of levels) {
    for (const skill of skills) {
      for (const preset of presets) {
        for (const seed of seeds) {
          const override = opts.profileTable?.[level];
          out.push(runNoviceMatch({ preset, level, seed, skill, ...(override ? { profileOverride: override } : {}) }));
          opts.onMatch?.(out.length, total);
        }
      }
    }
  }
  return out;
}

export type Stat = { mean: number; se: number };
export type NoviceCell = {
  level: Difficulty;
  skill: DriverId;
  matches: number;
  wins: number;
  draws: number;
  losses: number;
  /** Wins + half draws, as a fraction of matches. */
  scorePct: Stat;
  goalsFor: Stat;
  goalsAgainst: Stat;
  goalDiff: Stat & { sd: number };
  shots: Stat;
  passes: Stat;
  checks: Stat;
  /** Home-team possession share of held-ball ticks. */
  possessionPct: Stat;
  /** The human seat's own play: shots, passes, successful checks per match; share of playing time it carried the ball. */
  botShots: Stat;
  botPasses: Stat;
  botChecks: Stat;
  botCarryPct: Stat;
};

function stat(xs: readonly number[]): Stat & { sd: number } {
  const n = xs.length;
  if (n === 0) return { mean: 0, se: 0, sd: 0 };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const variance = n > 1 ? xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1) : 0;
  const sd = Math.sqrt(variance);
  return { mean, se: sd / Math.sqrt(n), sd };
}

export function summarizeNovice(matches: readonly NoviceMatch[], level: Difficulty, skill: DriverId): NoviceCell {
  const ms = matches.filter((m) => m.setup.level === level && m.setup.skill === skill);
  const score = ms.map((m) => (m.goalsFor > m.goalsAgainst ? 1 : m.goalsFor === m.goalsAgainst ? 0.5 : 0));
  const gd = stat(ms.map((m) => m.goalsFor - m.goalsAgainst));
  const poss = ms.map((m) => {
    const t = m.possessionTicks + m.oppPossessionTicks;
    return t > 0 ? m.possessionTicks / t : 0.5;
  });
  const s = (f: (m: NoviceMatch) => number): Stat => {
    const r = stat(ms.map(f));
    return { mean: r.mean, se: r.se };
  };
  const sc = stat(score);
  return {
    level,
    skill,
    matches: ms.length,
    wins: score.filter((x) => x === 1).length,
    draws: score.filter((x) => x === 0.5).length,
    losses: score.filter((x) => x === 0).length,
    scorePct: { mean: sc.mean, se: sc.se },
    goalsFor: s((m) => m.goalsFor),
    goalsAgainst: s((m) => m.goalsAgainst),
    goalDiff: { mean: gd.mean, se: gd.se, sd: gd.sd },
    shots: s((m) => m.shots),
    passes: s((m) => m.passes),
    checks: s((m) => m.checks),
    possessionPct: { mean: stat(poss).mean, se: stat(poss).se },
    botShots: s((m) => m.bot.shots),
    botPasses: s((m) => m.bot.passes),
    botChecks: s((m) => m.bot.checks),
    botCarryPct: (() => {
      const r = stat(ms.map((m) => (m.bot.playingTicks > 0 ? m.bot.carryTicks / m.bot.playingTicks : 0)));
      return { mean: r.mean, se: r.se };
    })(),
  };
}

/** Proposed targets: novice-bot score% by level; 'regular' is novice + REGULAR_BONUS. */
export const NOVICE_TARGETS: Readonly<Record<Difficulty, number>> = {
  rookie: 0.7,
  amateur: 0.55,
  pro: 0.4,
  allstar: 0.25,
  legend: 0.1,
};
/** Regular-minus-novice score% gap the targets expect: 10 to 15 points, midpoint used as the target. */
export const REGULAR_BONUS = { min: 0.1, max: 0.15, mid: 0.125 } as const;

export type TargetStatus = 'ok' | 'too hard' | 'too easy';
export type TargetCheck = { target: number; diff: number; tolerance: number; status: TargetStatus };

/** Compare a measured cell with its target. Tolerance = max(5 points, 2 standard errors). */
export function checkTarget(cell: NoviceCell): TargetCheck {
  const target = Math.min(1, NOVICE_TARGETS[cell.level] + (cell.skill === 'regular' ? REGULAR_BONUS.mid : 0));
  const diff = cell.scorePct.mean - target;
  const tolerance = Math.max(0.05, 2 * cell.scorePct.se);
  const status: TargetStatus = Math.abs(diff) <= tolerance ? 'ok' : diff < 0 ? 'too hard' : 'too easy';
  return { target, diff, tolerance, status };
}

export function summarizeAll(matches: readonly NoviceMatch[], levels: readonly Difficulty[] = DIFFICULTIES, skills: readonly DriverId[] = NOVICE_SKILLS): NoviceCell[] {
  return levels.flatMap((level) => skills.map((skill) => summarizeNovice(matches, level, skill)));
}

// ---------------------------------------------------------------------------
// Rendering

const pct = (s: Stat): string => `${(s.mean * 100).toFixed(1)} ± ${(s.se * 100).toFixed(1)}`;
const num = (s: Stat, d = 2): string => `${s.mean.toFixed(d)} ± ${s.se.toFixed(d)}`;


const MODEL_NOTES: readonly string[] = [
  '## Model, assumptions and limits',
  '',
  '- **Setup = solo play.** The bot is the home human seat (`stepMatch(state, botIntent, cpu)` with no cpu entry for its athlete, so the human-seat rules apply: defensive switch targeting, keeper control, auto-switch). The other four home athletes are the AI at `TEAMMATE_DIFFICULTY` (pro); the away team is the level under test. No change to `src/game`.',
  '- **Input is what a keyboard produces.** 8-way quantized direction (WASD combinations), held for a random 100-400 ms, sprint as a boolean, one action tap per tick. Perception and every tap are delayed by a reaction lag (novice about 250 ms plus jitter, regular about 120 ms plus jitter); the ball is chased where it was one lag ago.',
  '- **novice (first-time player).** Runs at the ball, overruns it, dribbles straight at goal with a wide steering error (the 8-way quantizing adds more), shoots inside about 250 units when roughly facing the goal, passes rarely (the nearest teammate), checks rarely, sprints in random bursts, almost never switches by hand (the auto-switch does it).',
  '- **regular (casual player).** Leads the ball, steers more accurately, passes more often to an open teammate ahead, shoots inside about 300 units with a tighter aim, checks a carrier in reach, sprints on long runs while stamina lasts, supports a teammate\'s carry, switches when a teammate is clearly closer to the ball.',
  '- **Not modelled.** Learning during a match, dodging defenders (the regular only picks open passes), reading the AI\'s patterns, frustration or fatigue, the keyboard ergonomics that make real novices drop inputs. A real new player is more varied than either preset.',
  '- **A relative yardstick only.** Use it to compare levels, and before and after an AI change on the same seeds (`--seed`, common random numbers across levels). Absolute score % depends on the bot\'s choices; the owner\'s real playtests decide whether a level feels beatable.',
  '- **Team stats include the AI teammates;** the "seat itself" tables are the human seat only. "checks" counts checks that won the ball. Targets are proposals and may be adjusted with this data; status is ok when within max(5 points, 2 standard errors) of the target, regular targets being novice + 12.5 points.',
  '- **`idle` is degenerate, not a floor for teamwork:** a stationary human seat can hold the ball for most of a match, so the match drifts to a draw. Read it as "doing nothing is not punished by this level", not as a measure of the teammates.',
  '- **Reproduce:** `npm run sim -- --novice` (the full 30-seed run; the only form that rewrites this file). With any other flag (`--seeds`, `--seed`, `--levels`, `--skills`, `--presets`, `--profiles`, `--quick`) it only prints unless `--out path` is given. Tune an AI level with `--profiles overrides.json` (away profile overrides merged over `DIFFICULTY_PROFILES`) and compare against this file.',
];

export type NoviceMeta = { seeds: number; presets: number; baseSeed: number; source?: string; note?: string };

export function renderNoviceMarkdown(cells: readonly NoviceCell[], meta: NoviceMeta): string {
  const lines: string[] = [];
  lines.push('# Novice-human baseline (how hard is each AI level for a new player?)', '');
  lines.push(
    '> Generated by `npm run sim -- --novice`. A bot is only a RELATIVE yardstick; the owner\'s real playtests decide.',
    '',
  );
  const n = cells[0]?.matches ?? 0;
  lines.push(
    `${n} matches per level and skill (${meta.seeds} seeds x ${meta.presets} presets, base seed ${meta.baseSeed})` +
      (meta.source ? `, ${meta.source}` : '') +
      '. Home = the bot (human seat) + 4 AI teammates at pro; away = the level under test. ' +
      'Score % = (wins + half draws) / matches. Every ± is one standard error.',
    '',
  );
  if (meta.note) lines.push(meta.note, '');

  const header = '| level | score % | target | diff (pts) | status | GF | GA | GD (SD) | team shots | team passes | possession % | W-D-L |';
  const sep = '|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---|';
  for (const skill of NOVICE_SKILLS) {
    if (!cells.some((x) => x.skill === skill)) continue;
    lines.push(`## ${skill}`, '', header, sep);
    for (const c of cells.filter((x) => x.skill === skill)) {
      const t = checkTarget(c);
      lines.push(
        `| ${c.level} | ${pct(c.scorePct)} | ${(t.target * 100).toFixed(0)} | ${t.diff >= 0 ? '+' : ''}${(t.diff * 100).toFixed(1)} | ${t.status} | ` +
          `${num(c.goalsFor)} | ${num(c.goalsAgainst)} | ${c.goalDiff.mean.toFixed(2)} (${c.goalDiff.sd.toFixed(2)}) | ` +
          `${num(c.shots, 1)} | ${num(c.passes, 1)} | ${pct(c.possessionPct)} | ${c.wins}-${c.draws}-${c.losses} |`,
      );
    }
    lines.push('');
    lines.push(
      `The ${skill} seat itself, per match:`,
      '',
      '| level | own shots | own passes | own checks (won the ball) | carries the ball (% of play) |',
      '|---|---:|---:|---:|---:|',
    );
    for (const c of cells.filter((x) => x.skill === skill)) {
      lines.push(`| ${c.level} | ${num(c.botShots, 1)} | ${num(c.botPasses, 1)} | ${num(c.botChecks, 1)} | ${pct(c.botCarryPct)} |`);
    }
    lines.push('');
  }

  const refs = cells.filter((c) => (REFERENCE_DRIVERS as readonly string[]).includes(c.skill));
  if (refs.length > 0) {
    lines.push(
      '## Reference points',
      '',
      '`idle` = the human seat stands still (only the 4 AI teammates play): the floor. `ai` = the AI also drives the human seat, ' +
        'with no input limits: the ceiling of a perfectly cooperative human. A bot that scores BELOW idle is hurting its team.',
      '',
      '| level | driver | score % | GF | GA | W-D-L |',
      '|---|---|---:|---:|---:|---|',
    );
    for (const c of refs) {
      lines.push(`| ${c.level} | ${c.skill} | ${pct(c.scorePct)} | ${num(c.goalsFor)} | ${num(c.goalsAgainst)} | ${c.wins}-${c.draws}-${c.losses} |`);
    }
    lines.push('');
  }

  lines.push('## Regular minus novice', '', '| level | novice % | regular % | gap (pts) | expected gap |', '|---|---:|---:|---:|---|');
  for (const level of new Set(cells.map((c) => c.level))) {
    const nv = cells.find((c) => c.level === level && c.skill === 'novice');
    const rg = cells.find((c) => c.level === level && c.skill === 'regular');
    if (!nv || !rg) continue;
    const gap = rg.scorePct.mean - nv.scorePct.mean;
    const se = Math.hypot(rg.scorePct.se, nv.scorePct.se);
    lines.push(
      `| ${level} | ${(nv.scorePct.mean * 100).toFixed(1)} | ${(rg.scorePct.mean * 100).toFixed(1)} | ${(gap * 100).toFixed(1)} ± ${(se * 100).toFixed(1)} | ${(REGULAR_BONUS.min * 100).toFixed(0)}-${(REGULAR_BONUS.max * 100).toFixed(0)} |`,
    );
  }
  lines.push('', ...MODEL_NOTES, '');
  return lines.join('\n');
}

export function renderNoviceConsole(cells: readonly NoviceCell[]): string {
  const lines = ['level    skill    score%        target  diff    status    GF    GA   shots passes poss%'];
  for (const c of cells) {
    const t = checkTarget(c);
    lines.push(
      `${c.level.padEnd(8)} ${c.skill.padEnd(8)} ${pct(c.scorePct).padEnd(13)} ${(t.target * 100).toFixed(0).padStart(5)}  ${((t.diff >= 0 ? '+' : '') + (t.diff * 100).toFixed(1)).padStart(6)}  ${t.status.padEnd(8)} ` +
        `${c.goalsFor.mean.toFixed(2)} ${c.goalsAgainst.mean.toFixed(2)} ${c.shots.mean.toFixed(1).padStart(6)} ${c.passes.mean.toFixed(1).padStart(6)} ${(c.possessionPct.mean * 100).toFixed(1).padStart(5)}`,
    );
  }
  return lines.join('\n');
}
