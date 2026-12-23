// Headless, deterministic AI-vs-AI batch runner (Worker D).
//
// Drives the match exactly like the browser driver does in spectate mode: one fixed step per
// iteration, `buildCpuIntents(state, { controlHome: true })` for all ten athletes, the
// controlled home athlete's intent taken from that map and passed as the human intent. The
// runner only reads MatchState; stepMatch is the only code that mutates it.

import { buildCpuIntents, type CpuOptions } from '../game/ai';
import type { AiStyle } from '../game/ai-style';
import { COURT, DIFFICULTIES, DIFFICULTY_PROFILES, GOAL_BOTTOM, GOAL_TOP, MATCH_TICKS, PRESETS } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import { createRng, randomSeed } from '../game/rng';
import type {
  AiProfile,
  Difficulty,
  Intent,
  MatchPreset,
  MatchSetup,
  MatchState,
  MatchStats,
  Team,
  Vec,
} from '../game/types';

/** The subset of the game API the runner needs. Injectable so tests can spy on it. */
export interface SimEngine {
  createMatch(preset: MatchPreset, setup: Partial<Omit<MatchSetup, 'preset'>>): MatchState;
  stepMatch(state: MatchState, human: Intent, cpu: ReadonlyMap<number, Intent>): void;
  buildCpuIntents(state: Readonly<MatchState>, opts: CpuOptions): ReadonlyMap<number, Intent>;
}

export const DEFAULT_ENGINE: SimEngine = { createMatch, stepMatch, buildCpuIntents };

const TEAMS: readonly Team[] = ['home', 'away'];
const IDLE: Intent = { move: { x: 0, y: 0 } };

/** Hard stop: a healthy match needs MATCH_TICKS plus goal stoppages (~54 ticks per goal). */
export const MAX_STEPS = MATCH_TICKS * 4;

export type RunOptions = {
  engine?: SimEngine;
  /** Per-side AiProfile override (forwarded to buildCpuIntents). */
  profiles?: Partial<Record<Team, AiProfile>>;
  /** Per-side AI style (dev/internal; forwarded to buildCpuIntents). Default standard. */
  styles?: Partial<Record<Team, AiStyle>>;
  /** Record a replay frame every N steps (0 or absent = no replay). */
  replayEvery?: number;
};

/** Behavior probes the simulation does not count itself. */
export type Probes = {
  /** Summed athlete displacement per team (units). ~0 means an idle team. */
  distance: Record<Team, number>;
  /** Longest run of playing ticks in which the ball did not move. */
  maxBallStillTicks: number;
  /** Playing ticks (phase was 'playing' before the step). */
  playingTicks: number;
  /** Loose-ball spells by what made the ball loose and how the spell ended. */
  loose: LooseBreakdown;
  /** Team that took first possession after each kickoff (`none`: goal or clock first). */
  kickoffs: Record<Team | 'none', number>;
  /** One entry per goal, in order. */
  goals: GoalRecord[];
};

/**
 * A goal. `y` = where the ball crossed the goal line. `fromX/fromY` = where the scoring play
 * started: the releaser's position for a loose ball (shot, pass, clearance), or the carrier's
 * position for a carried ball. `own` = the ball was last released by the conceding team.
 */
export type GoalRecord = {
  team: Team;
  y: number;
  fromX: number;
  fromY: number;
  cause: LooseCause;
  own: boolean;
};

/** What made the ball loose. `clearance` = keeper shootOrCheck release. */
export const LOOSE_CAUSES = ['shot', 'clearance', 'pass', 'check', 'kickoff', 'other'] as const;
export type LooseCause = (typeof LOOSE_CAUSES)[number];
/**
 * How a loose spell ended, relative to the releasing team (kickoff: relative to home; the
 * ball starts neutral at center). `clock` = full time while loose.
 */
export const LOOSE_ENDS = ['own-field', 'own-keeper', 'opp-field', 'opp-keeper', 'goal', 'clock'] as const;
export type LooseEnd = (typeof LOOSE_ENDS)[number];
export type SpellCount = { spells: number; ticks: number };
export type LooseBreakdown = Record<LooseCause, Record<LooseEnd, SpellCount>>;

export function emptyLoose(): LooseBreakdown {
  const ends = () =>
    Object.fromEntries(LOOSE_ENDS.map((e) => [e, { spells: 0, ticks: 0 }])) as Record<LooseEnd, SpellCount>;
  return Object.fromEntries(LOOSE_CAUSES.map((c) => [c, ends()])) as LooseBreakdown;
}

/** Compact replay: positions rounded to 0.1 unit, athletes in `athletes` order. */
export type Replay = {
  version: 1;
  setup: { presetId: string; difficulty: Record<Team, Difficulty>; seed: number };
  every: number;
  athletes: { id: number; team: Team; role: 'field' | 'keeper' }[];
  /** [step, phase, homeScore, awayScore, ballX, ballY, carrierId|-1, ...athleteXY] */
  frames: number[][];
  final: Record<Team, number>;
};

export type MatchResult = {
  score: Record<Team, number>;
  stats: MatchStats;
  /** stepMatch calls until phase 'finished'. */
  ticks: number;
  /** True if the match hit MAX_STEPS without finishing. */
  timedOut: boolean;
  probes: Probes;
  replay?: Replay;
};

const isFinished = (s: Readonly<MatchState>): boolean => s.phase === 'finished';

const PHASE_CODE = { playing: 0, goal: 1, finished: 2 } as const;
const r1 = (v: number): number => Math.round(v * 10) / 10;

function captureFrame(state: Readonly<MatchState>, step: number, order: readonly number[]): number[] {
  const byId = new Map(state.athletes.map((a) => [a.id, a] as const));
  const frame = [
    step,
    PHASE_CODE[state.phase],
    state.score.home,
    state.score.away,
    r1(state.ball.position.x),
    r1(state.ball.position.y),
    state.ball.carrierId ?? -1,
  ];
  for (const id of order) {
    const a = byId.get(id)!;
    frame.push(r1(a.position.x), r1(a.position.y));
  }
  return frame;
}

function cloneStats(stats: MatchStats): MatchStats {
  return {
    home: { ...stats.home },
    away: { ...stats.away },
    looseTicks: stats.looseTicks,
  };
}

/** Run one full AI-vs-AI match headless. Pure and deterministic for a given setup. */
export function runMatch(setup: MatchSetup, opts: RunOptions = {}): MatchResult {
  const engine = opts.engine ?? DEFAULT_ENGINE;
  const cpuOpts: CpuOptions = { controlHome: true };
  if (opts.profiles) cpuOpts.profiles = opts.profiles;
  if (opts.styles) cpuOpts.styles = opts.styles;

  const state = engine.createMatch(setup.preset, { difficulty: setup.difficulty, seed: setup.seed });
  const order = [...state.athletes].map((a) => a.id).sort((a, b) => a - b);
  const every = opts.replayEvery && opts.replayEvery > 0 ? Math.floor(opts.replayEvery) : 0;
  const frames: number[][] = [];

  const probes: Probes = {
    distance: { home: 0, away: 0 },
    maxBallStillTicks: 0,
    playingTicks: 0,
    loose: emptyLoose(),
    kickoffs: { home: 0, away: 0, none: 0 },
    goals: [],
  };
  const prevPos = new Map<number, { x: number; y: number }>();
  for (const a of state.athletes) prevPos.set(a.id, { x: a.position.x, y: a.position.y });
  let ballStill = 0;
  let spell: { cause: LooseCause; team: Team; ticks: number; from: Vec } | null = null;
  let kickoffPending = true;
  let awaitingKickoff = true;

  let ticks = 0;
  if (every) frames.push(captureFrame(state, 0, order));
  while (!isFinished(state) && ticks < MAX_STEPS) {
    const wasPlaying = state.phase === 'playing';
    const bx = state.ball.position.x;
    const by = state.ball.position.y;

    const prevPhase = state.phase;
    const prevCarrier = state.ball.carrierId === null ? null : state.athletes.find((a) => a.id === state.ball.carrierId) ?? null;
    const prevCarrierPos = prevCarrier ? { ...prevCarrier.position } : { x: bx, y: by };
    const prevScore = { ...state.score };
    const prevGoals = prevScore.home + prevScore.away;
    const prevLoose = state.stats.looseTicks;
    const prevCounts = {
      shots: { home: state.stats.home.shots, away: state.stats.away.shots },
      passes: { home: state.stats.home.passes, away: state.stats.away.passes },
      checks: { home: state.stats.home.checks, away: state.stats.away.checks },
    };

    const intents = engine.buildCpuIntents(state, cpuOpts);
    const human = intents.get(state.controlledId.home ?? -1) ?? IDLE;
    engine.stepMatch(state, human, intents);
    ticks += 1;

    // Loose-ball spells.
    const dLoose = state.stats.looseTicks - prevLoose;
    const scored = state.score.home + state.score.away !== prevGoals;
    const carrierId = state.ball.carrierId;
    if (spell) {
      spell.ticks += dLoose;
    } else if (wasPlaying && carrierId === null && (dLoose > 0 || scored || prevCarrier !== null)) {
      let cause: LooseCause = 'other';
      let team: Team = 'home';
      if (prevCarrier) {
        team = prevCarrier.team;
        const other: Team = team === 'home' ? 'away' : 'home';
        if (state.stats[team].shots > prevCounts.shots[team]) cause = prevCarrier.role === 'keeper' ? 'clearance' : 'shot';
        else if (state.stats[team].passes > prevCounts.passes[team]) cause = 'pass';
        else if (state.stats[other].checks > prevCounts.checks[other]) cause = 'check';
      } else if (kickoffPending) {
        cause = 'kickoff';
      }
      spell = { cause, team, ticks: dLoose, from: prevCarrierPos };
    }
    if (scored) {
      const team: Team = state.score.home !== prevScore.home ? 'home' : 'away';
      const ex = state.ball.position.x;
      const ey = state.ball.position.y;
      const lineX = team === 'home' ? COURT.width : 0;
      const t = ex !== bx ? (lineX - bx) / (ex - bx) : 1;
      const y = Math.min(Math.max(by + (ey - by) * Math.min(Math.max(t, 0), 1), GOAL_TOP), GOAL_BOTTOM);
      const from = spell?.from ?? prevCarrierPos;
      probes.goals.push({
        team,
        y,
        fromX: from.x,
        fromY: from.y,
        cause: spell?.cause ?? 'other',
        own: spell ? spell.team !== team : false,
      });
    }
    if (awaitingKickoff) {
      if (carrierId !== null) {
        probes.kickoffs[state.athletes.find((a) => a.id === carrierId)!.team] += 1;
        awaitingKickoff = false;
      } else if (scored || isFinished(state)) {
        probes.kickoffs.none += 1;
        awaitingKickoff = false;
      }
    }
    if (prevPhase === 'goal' && state.phase === 'playing') {
      kickoffPending = true;
      awaitingKickoff = true;
    }
    if (wasPlaying) kickoffPending = false;
    if (spell) {
      let end: LooseEnd | null = null;
      if (scored) end = 'goal';
      else if (carrierId !== null) {
        const holder = state.athletes.find((a) => a.id === carrierId)!;
        end = `${holder.team === spell.team ? 'own' : 'opp'}-${holder.role}` as LooseEnd;
      } else if (isFinished(state)) end = 'clock';
      if (end) {
        const slot = probes.loose[spell.cause][end];
        slot.spells += 1;
        slot.ticks += spell.ticks;
        spell = null;
      }
    }

    if (wasPlaying) {
      probes.playingTicks += 1;
      for (const a of state.athletes) {
        const p = prevPos.get(a.id)!;
        probes.distance[a.team] += Math.hypot(a.position.x - p.x, a.position.y - p.y);
      }
      if (state.ball.position.x === bx && state.ball.position.y === by) {
        ballStill += 1;
        if (ballStill > probes.maxBallStillTicks) probes.maxBallStillTicks = ballStill;
      } else {
        ballStill = 0;
      }
    } else {
      ballStill = 0;
    }
    for (const a of state.athletes) {
      const p = prevPos.get(a.id)!;
      p.x = a.position.x;
      p.y = a.position.y;
    }
    if (every && (ticks % every === 0 || isFinished(state))) {
      frames.push(captureFrame(state, ticks, order));
    }
  }

  const result: MatchResult = {
    score: { ...state.score },
    stats: cloneStats(state.stats),
    ticks,
    timedOut: !isFinished(state),
    probes,
  };
  if (every) {
    const byId = new Map(state.athletes.map((a) => [a.id, a] as const));
    result.replay = {
      version: 1,
      setup: { presetId: setup.preset.id, difficulty: { ...setup.difficulty }, seed: setup.seed },
      every,
      athletes: order.map((id) => {
        const a = byId.get(id)!;
        return { id, team: a.team, role: a.role };
      }),
      frames,
      final: { ...state.score },
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Batch

export type BatchOptions = {
  levels?: readonly Difficulty[];
  presets?: readonly MatchPreset[];
  /** Seeds per (home level, away level, preset). */
  seeds?: number;
  /** Base seed for the createRng seed sequence. */
  baseSeed?: number;
  engine?: SimEngine;
  /** Per-level AiProfile overrides (partial fields merged over DIFFICULTY_PROFILES) for tuning sweeps. */
  profileTable?: Partial<Record<Difficulty, Partial<AiProfile>>>;
  /** AI style per side for every match in the batch (dev/internal). Default standard. */
  styles?: Partial<Record<Team, AiStyle>>;
  /** Wall clock in ms (injectable so tests stay deterministic). */
  now?: () => number;
  onMatch?: (done: number, total: number) => void;
};

export type MatchRecord = {
  home: Difficulty;
  away: Difficulty;
  presetId: string;
  seed: number;
  result: MatchResult;
  wallMs: number;
};

/** The seed list shared by every matchup (common random numbers across pairs). */
export function seedList(count: number, baseSeed = 1): number[] {
  const rng = createRng(baseSeed);
  return Array.from({ length: count }, () => randomSeed(rng));
}

/** Every ordered (home, away) level pair, including mirror matches, x presets x seeds. */
export function runBatch(opts: BatchOptions = {}): MatchRecord[] {
  const levels = opts.levels ?? DIFFICULTIES;
  const presets = opts.presets ?? PRESETS;
  const seeds = seedList(opts.seeds ?? 6, opts.baseSeed ?? 1);
  const now = opts.now ?? (() => performance.now());
  const total = levels.length * levels.length * presets.length * seeds.length;
  const records: MatchRecord[] = [];
  const table = opts.profileTable;
  const profileFor = (d: Difficulty): AiProfile => ({ ...DIFFICULTY_PROFILES[d], ...table?.[d] });
  for (const home of levels) {
    for (const away of levels) {
      for (const preset of presets) {
        for (const seed of seeds) {
          const t0 = now();
          const runOpts: RunOptions = {};
          if (opts.engine) runOpts.engine = opts.engine;
          if (table) runOpts.profiles = { home: profileFor(home), away: profileFor(away) };
          if (opts.styles) runOpts.styles = opts.styles;
          const result = runMatch({ preset, difficulty: { home, away }, seed }, runOpts);
          records.push({ home, away, presetId: preset.id, seed, result, wallMs: now() - t0 });
          opts.onMatch?.(records.length, total);
        }
      }
    }
  }
  return records;
}

// ---------------------------------------------------------------------------
// Aggregation

export type Wdl = { w: number; d: number; l: number };
export const points = (r: Wdl): number => r.w * 3 + r.d;

/** Per-side aggregates, always from the perspective of one level. */
export type SideSummary = {
  matches: number;
  wdl: Wdl;
  goalsFor: number;
  goalsAgainst: number;
  shots: number;
  /** Opponent shots (keeper clearances included), for save %. */
  shotsAgainst: number;
  passes: number;
  completedPasses: number;
  checks: number;
  possessionTicks: number;
  distance: number;
};

export type Summary = SideSummary & {
  /** Means per match. */
  mean: {
    goalsFor: number;
    goalsAgainst: number;
    shots: number;
    passes: number;
    completedPasses: number;
    checks: number;
    /** Share of playing ticks with this side carrying. */
    possessionPct: number;
    distance: number;
  };
  points: number;
  pointsPerMatch: number;
};

function emptySide(): SideSummary {
  return {
    matches: 0,
    wdl: { w: 0, d: 0, l: 0 },
    goalsFor: 0,
    goalsAgainst: 0,
    shots: 0,
    shotsAgainst: 0,
    passes: 0,
    completedPasses: 0,
    checks: 0,
    possessionTicks: 0,
    distance: 0,
  };
}

function addSide(acc: SideSummary, rec: MatchRecord, side: Team): void {
  const other: Team = side === 'home' ? 'away' : 'home';
  const { score, stats, probes } = rec.result;
  acc.matches += 1;
  if (score[side] > score[other]) acc.wdl.w += 1;
  else if (score[side] === score[other]) acc.wdl.d += 1;
  else acc.wdl.l += 1;
  acc.goalsFor += score[side];
  acc.goalsAgainst += score[other];
  acc.shots += stats[side].shots;
  acc.shotsAgainst += stats[other].shots;
  acc.passes += stats[side].passes;
  acc.completedPasses += stats[side].completedPasses;
  acc.checks += stats[side].checks;
  acc.possessionTicks += stats[side].possessionTicks;
  acc.distance += probes.distance[side];
}

function finishSide(acc: SideSummary, playingTicks: number): Summary {
  const n = Math.max(acc.matches, 1);
  return {
    ...acc,
    mean: {
      goalsFor: acc.goalsFor / n,
      goalsAgainst: acc.goalsAgainst / n,
      shots: acc.shots / n,
      passes: acc.passes / n,
      completedPasses: acc.completedPasses / n,
      checks: acc.checks / n,
      possessionPct: playingTicks > 0 ? (100 * acc.possessionTicks) / playingTicks : 0,
      distance: acc.distance / n,
    },
    points: points(acc.wdl),
    pointsPerMatch: points(acc.wdl) / n,
  };
}

/** Summary for `level` over the records where it plays (either side). Mirror matches count both sides. */
export function summarizeLevel(records: readonly MatchRecord[], level: Difficulty, vs?: Difficulty): Summary {
  const acc = emptySide();
  let playing = 0;
  for (const rec of records) {
    for (const side of TEAMS) {
      const other: Team = side === 'home' ? 'away' : 'home';
      if (rec[side] !== level) continue;
      if (vs !== undefined && rec[other] !== vs) continue;
      addSide(acc, rec, side);
      playing += rec.result.probes.playingTicks;
    }
  }
  return finishSide(acc, playing);
}

/** W/D/L for the home-level row vs the away-level column, from the row's perspective. */
export function cellWdl(records: readonly MatchRecord[], home: Difficulty, away: Difficulty): Wdl {
  const wdl: Wdl = { w: 0, d: 0, l: 0 };
  for (const rec of records) {
    if (rec.home !== home || rec.away !== away) continue;
    const { home: h, away: a } = rec.result.score;
    if (h > a) wdl.w += 1;
    else if (h === a) wdl.d += 1;
    else wdl.l += 1;
  }
  return wdl;
}

export type HeadToHead = {
  weaker: Difficulty;
  stronger: Difficulty;
  /** Points over both home/away orders, from each level's perspective. */
  weakerPoints: number;
  strongerPoints: number;
  goalDiff: number;
  ok: boolean;
};

export type Ordering = {
  headToHead: HeadToHead[];
  /** Overall points per match per level, levels in order. */
  overall: { level: Difficulty; ppm: number }[];
  overallMonotonic: boolean;
  adjacentMonotonic: boolean;
  allPairsMonotonic: boolean;
};

/** Strength-ordering check: every stronger level must out-point every weaker level head-to-head. */
export function checkOrdering(records: readonly MatchRecord[], levels: readonly Difficulty[]): Ordering {
  const headToHead: HeadToHead[] = [];
  for (let i = 0; i < levels.length; i += 1) {
    for (let j = i + 1; j < levels.length; j += 1) {
      const weaker = levels[i]!;
      const stronger = levels[j]!;
      const s = summarizeLevel(records, stronger, weaker);
      const w = summarizeLevel(records, weaker, stronger);
      headToHead.push({
        weaker,
        stronger,
        weakerPoints: w.points,
        strongerPoints: s.points,
        goalDiff: s.goalsFor - s.goalsAgainst,
        ok: s.points > w.points,
      });
    }
  }
  // Overall excludes mirror matches so every level faces the same opponents set minus itself.
  const overall = levels.map((level) => {
    const others = records.filter((r) => r.home !== r.away);
    return { level, ppm: summarizeLevel(others, level).pointsPerMatch };
  });
  const overallMonotonic = overall.every((o, i) => i === 0 || o.ppm > overall[i - 1]!.ppm);
  const isAdjacent = (h: HeadToHead) => levels.indexOf(h.stronger) - levels.indexOf(h.weaker) === 1;
  return {
    headToHead,
    overall,
    overallMonotonic,
    adjacentMonotonic: headToHead.filter(isAdjacent).every((h) => h.ok),
    allPairsMonotonic: headToHead.every((h) => h.ok),
  };
}

export type Global = {
  matches: number;
  meanTotalGoals: number;
  meanShots: number;
  meanPasses: number;
  meanCompletedPasses: number;
  meanChecks: number;
  loosePct: number;
  /** False when the simulation kept no possession/loose counters (looseTicks + possession = 0). */
  hasPossessionStats: boolean;
  meanTicks: number;
  meanWallMs: number;
  totalWallMs: number;
  timedOut: number;
};

export function summarizeGlobal(records: readonly MatchRecord[]): Global {
  const n = Math.max(records.length, 1);
  let goals = 0;
  let shots = 0;
  let passes = 0;
  let completed = 0;
  let checks = 0;
  let loose = 0;
  let possession = 0;
  let playing = 0;
  let ticks = 0;
  let wall = 0;
  let timedOut = 0;
  for (const rec of records) {
    const { score, stats, probes } = rec.result;
    goals += score.home + score.away;
    shots += stats.home.shots + stats.away.shots;
    passes += stats.home.passes + stats.away.passes;
    completed += stats.home.completedPasses + stats.away.completedPasses;
    checks += stats.home.checks + stats.away.checks;
    loose += stats.looseTicks;
    possession += stats.home.possessionTicks + stats.away.possessionTicks;
    playing += probes.playingTicks;
    ticks += rec.result.ticks;
    wall += rec.wallMs;
    if (rec.result.timedOut) timedOut += 1;
  }
  return {
    matches: records.length,
    meanTotalGoals: goals / n,
    meanShots: shots / n,
    meanPasses: passes / n,
    meanCompletedPasses: completed / n,
    meanChecks: checks / n,
    loosePct: playing > 0 ? (100 * loose) / playing : 0,
    hasPossessionStats: loose + possession > 0,
    meanTicks: ticks / n,
    meanWallMs: wall / n,
    totalWallMs: wall,
    timedOut,
  };
}

/** Loose-spell totals across records (sums; divide by records.length for per-match means). */
export function summarizeLoose(records: readonly MatchRecord[]): LooseBreakdown {
  const acc = emptyLoose();
  for (const rec of records) {
    for (const c of LOOSE_CAUSES) {
      for (const e of LOOSE_ENDS) {
        acc[c][e].spells += rec.result.probes.loose[c][e].spells;
        acc[c][e].ticks += rec.result.probes.loose[c][e].ticks;
      }
    }
  }
  return acc;
}

/** Wilson score interval for k successes out of n (z = 1.96 for 95%). */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1];
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

export type SideBalance = {
  /** Units: one per mirror match, one per (A v B, B v A) pair on the same preset and seed. */
  units: number;
  homePointsPerMatch: number;
  awayPointsPerMatch: number;
  /** Mean home-minus-away points per match over units (level effects cancel within a pair). */
  gap: number;
  z: number;
  /** Two-sided 95% significance of the gap. */
  significant: boolean;
  homeWins: number;
  awayWins: number;
  /** Wilson 95% CI on the home share of decisive matches. */
  homeShareCi: [number, number];
};

const matchPoints = (own: number, opp: number): number => (own > opp ? 3 : own === opp ? 1 : 0);

/**
 * Home-vs-away balance over a batch. Each mirror match is one unit; each ordered pair is matched
 * with its reverse order on the same preset and seed, so the level difference cancels and what is
 * left is the side effect.
 */
export function sideBalance(records: readonly MatchRecord[]): SideBalance {
  const byKey = new Map<string, MatchRecord>();
  const key = (h: string, a: string, r: MatchRecord) => `${h}|${a}|${r.presetId}|${r.seed}`;
  for (const r of records) byKey.set(key(r.home, r.away, r), r);
  const units: number[] = [];
  let hp = 0;
  let ap = 0;
  let hw = 0;
  let aw = 0;
  for (const r of records) {
    const { home: h, away: a } = r.result.score;
    hp += matchPoints(h, a);
    ap += matchPoints(a, h);
    if (h > a) hw += 1;
    else if (a > h) aw += 1;
    const diff = matchPoints(h, a) - matchPoints(a, h);
    if (r.home === r.away) {
      units.push(diff);
    } else if (DIFFICULTIES.indexOf(r.home) < DIFFICULTIES.indexOf(r.away)) {
      const twin = byKey.get(key(r.away, r.home, r));
      if (twin) {
        const t = twin.result.score;
        units.push((diff + matchPoints(t.home, t.away) - matchPoints(t.away, t.home)) / 2);
      }
    }
  }
  const n = units.length;
  const mean = n > 0 ? units.reduce((x, y) => x + y, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(units.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1)) : 0;
  const z = sd > 0 ? mean / (sd / Math.sqrt(n)) : 0;
  const m = Math.max(records.length, 1);
  return {
    units: n,
    homePointsPerMatch: hp / m,
    awayPointsPerMatch: ap / m,
    gap: mean,
    z,
    significant: Math.abs(z) >= 1.96,
    homeWins: hw,
    awayWins: aw,
    homeShareCi: wilson(hw, hw + aw),
  };
}

// ---------------------------------------------------------------------------
// Health flags

export const TARGETS = {
  maxLoosePct: 40,
  goalsBand: [2, 8] as const,
  /** A team averaging less than this many units of movement per playing tick is idle. */
  minDistancePerTick: 1,
  /** Ball motionless this long in play suggests a stuck state. */
  maxBallStillTicks: 300,
} as const;

export type Flag = { severity: 'fail' | 'warn'; message: string };

export function healthFlags(records: readonly MatchRecord[], levels: readonly Difficulty[]): Flag[] {
  const flags: Flag[] = [];
  const g = summarizeGlobal(records);
  if (g.timedOut > 0) flags.push({ severity: 'fail', message: `${g.timedOut} matches never finished (hit ${MAX_STEPS} steps)` });
  if (!g.hasPossessionStats) {
    flags.push({ severity: 'fail', message: 'no possession or loose-ball ticks counted (state.stats not maintained)' });
  } else if (g.loosePct > TARGETS.maxLoosePct) {
    flags.push({ severity: 'fail', message: `loose ball ${g.loosePct.toFixed(1)}% > ${TARGETS.maxLoosePct}% target` });
  }
  const [lo, hi] = TARGETS.goalsBand;
  if (g.meanTotalGoals < lo || g.meanTotalGoals > hi) {
    flags.push({ severity: 'warn', message: `mean total goals ${g.meanTotalGoals.toFixed(2)} outside ${lo}-${hi} band` });
  }
  if (g.meanShots === 0) flags.push({ severity: 'fail', message: 'no shots recorded in any match' });
  if (g.meanChecks === 0) flags.push({ severity: 'fail', message: 'no checks recorded in any match' });
  if (g.meanPasses === 0) flags.push({ severity: 'fail', message: 'no passes recorded in any match' });

  // Per-level, per-side zero counters (a side that never shoots/checks/passes is degenerate).
  for (const level of levels) {
    for (const side of TEAMS) {
      const recs = records.filter((r) => r[side] === level);
      if (recs.length === 0) continue;
      const shots = recs.reduce((s, r) => s + r.result.stats[side].shots, 0);
      const checks = recs.reduce((s, r) => s + r.result.stats[side].checks, 0);
      const poss = recs.reduce((s, r) => s + r.result.stats[side].possessionTicks, 0);
      const dist = recs.reduce((s, r) => s + r.result.probes.distance[side], 0);
      const play = recs.reduce((s, r) => s + r.result.probes.playingTicks, 0);
      const zero: string[] = [];
      if (shots === 0) zero.push('shots');
      if (checks === 0) zero.push('checks');
      if (poss === 0) zero.push('possession');
      if (zero.length > 0 && g.meanShots + g.meanChecks > 0) {
        flags.push({ severity: 'warn', message: `${level} as ${side}: 0 ${zero.join(', 0 ')} over ${recs.length} matches` });
      }
      if (play > 0 && dist / play < TARGETS.minDistancePerTick) {
        flags.push({
          severity: 'fail',
          message: `${level} as ${side}: idle team (${(dist / play).toFixed(2)} units/tick summed over 5 athletes)`,
        });
      }
    }
  }

  // Same score on every seed for a matchup and preset.
  const groups = new Map<string, MatchRecord[]>();
  for (const r of records) {
    const key = `${r.home}|${r.away}|${r.presetId}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const constant: string[] = [];
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    const first = list[0]!.result.score;
    if (list.every((r) => r.result.score.home === first.home && r.result.score.away === first.away)) {
      constant.push(`${key.replaceAll('|', ' v ').replace(/ v ([^ ]+)$/, ' ($1)')} ${first.home}-${first.away}`);
    }
  }
  if (constant.length > 0) {
    flags.push({
      severity: constant.length === groups.size ? 'fail' : 'warn',
      message: `same score on every seed in ${constant.length}/${groups.size} matchups (seed has no effect)${
        constant.length <= 6 ? `: ${constant.join('; ')}` : ''
      }`,
    });
  }

  const stuck = records.filter((r) => r.result.probes.maxBallStillTicks >= TARGETS.maxBallStillTicks);
  if (stuck.length > 0) {
    const worst = Math.max(...stuck.map((r) => r.result.probes.maxBallStillTicks));
    flags.push({
      severity: 'warn',
      message: `${stuck.length} matches with the ball motionless >= ${TARGETS.maxBallStillTicks} playing ticks (worst ${worst})`,
    });
  }

  const side = sideBalance(records);
  if (side.significant) {
    flags.push({
      severity: 'fail',
      message: `side imbalance: ${side.gap >= 0 ? 'home' : 'away'} +${Math.abs(side.gap).toFixed(2)} pts/match over ${side.units} side-paired units (z ${side.z.toFixed(2)}, 95% two-sided)`,
    });
  }

  const ordering = checkOrdering(records, levels);
  if (!ordering.overallMonotonic) flags.push({ severity: 'fail', message: 'overall points per match not monotonic in level' });
  for (const h of ordering.headToHead.filter((x) => !x.ok)) {
    flags.push({
      severity: 'fail',
      message: `${h.stronger} does not out-point ${h.weaker} head-to-head (${h.strongerPoints} vs ${h.weakerPoints} pts, GD ${h.goalDiff >= 0 ? '+' : ''}${h.goalDiff})`,
    });
  }
  return flags;
}
