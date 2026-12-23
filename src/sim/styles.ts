// AI style comparison harness (dev/internal). See docs/ai-styles.md.
//
// Plays seeded AI-vs-AI matches at one difficulty level with a chosen style on each side and
// measures how the styles differ: goals, shots, possession (a pass in flight counts for the
// passer's team), completed passes, share of forward progress made on the flanks, the time from
// winning the ball in the own half to a shot (counter speed), swarms, and own-third turnovers.
// It only reads MatchState; stepMatch is the only code that mutates it.

import { buildCpuIntents } from '../game/ai';
import { attackPhase, depthOf, findHole, possessionOf, type AiStyle } from '../game/ai-style';
import { PRESETS } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { Difficulty, Intent, MatchPreset, MatchState, Team } from '../game/types';

const TEAMS: readonly Team[] = ['home', 'away'];
const IDLE: Intent = { move: { x: 0, y: 0 } };
/** The flanks: the outer thirds of the court height (the same bands as the lane-entry metric). */
const WING_BAND = 90;
/** A counter: possession won with the ball short of this depth, shot within COUNTER_WINDOW ticks. */
const COUNTER_START_DEPTH = 480;
const COUNTER_WINDOW = 300;
/** A fast break: the shot comes within this many ticks (3 s) of winning the ball in the own half. */
const FAST_BREAK_TICKS = 180;
/** Swarm episodes closer together than this many ticks count as one. */
const SWARM_MERGE = 90;
/** The own third, for turnover counts. */
const OWN_THIRD = 320;

export type TeamMetrics = {
  goalsFor: number;
  goalsAgainst: number;
  shots: number;
  passes: number;
  completedPasses: number;
  possessionTicks: number;
  playingTicks: number;
  /** Forward progress (units of ball depth gained while in possession), on the flanks and total. */
  progressWing: number;
  progressTotal: number;
  /** Counter shots (ball won in the own half, shot inside COUNTER_WINDOW) and their summed delay. */
  counterShots: number;
  counterTicks: number;
  /** Shots within FAST_BREAK_TICKS of winning the ball in the own half. */
  fastBreaks: number;
  /** Rising edges of the swarm phase (a hole found and exploited). */
  swarms: number;
  /** Possession lost with the ball in the own third. */
  ownThirdTurnovers: number;
  /** Backward completed-pass releases (the drop-back / recycle) per match. */
  backPasses: number;
};

export type StyleMatch = { home: TeamMetrics; away: TeamMetrics; score: Record<Team, number>; ticks: number };

const empty = (): TeamMetrics => ({
  goalsFor: 0,
  goalsAgainst: 0,
  shots: 0,
  passes: 0,
  completedPasses: 0,
  possessionTicks: 0,
  playingTicks: 0,
  progressWing: 0,
  progressTotal: 0,
  counterShots: 0,
  counterTicks: 0,
  fastBreaks: 0,
  swarms: 0,
  ownThirdTurnovers: 0,
  backPasses: 0,
});

/** Play one match with `styles` on the two sides and gather the metrics. */
export function runStyleMatch(
  preset: MatchPreset,
  level: Difficulty,
  seed: number,
  styles: Record<Team, AiStyle>,
): StyleMatch {
  const s: MatchState = createMatch(preset, { difficulty: { home: level, away: level }, seed });
  const m: Record<Team, TeamMetrics> = { home: empty(), away: empty() };
  const lastShots: Record<Team, number> = { home: 0, away: 0 };
  const lastPasses: Record<Team, number> = { home: 0, away: 0 };
  const lastSwarmTick: Record<Team, number> = { home: -1e9, away: -1e9 };
  let holder: Team | null = null;
  let lastCarrier: { team: Team; depth: number } | null = null;
  let spell: { team: Team; start: number; startDepth: number } | null = null;
  const prevBallDepth: Record<Team, number> = { home: 0, away: 0 };
  let tick = 0;
  let guard = 0;
  while (s.phase !== 'finished' && guard++ < 30000) {
    const playing = s.phase === 'playing';
    const carrierBefore = s.athletes.find((a) => a.id === s.ball.carrierId);
    const cpu = buildCpuIntents(s, { controlHome: true, styles });
    stepMatch(s, cpu.get(s.controlledId.home ?? -1) ?? IDLE, cpu);
    tick += 1;
    if (!playing) continue;

    for (const t of TEAMS) {
      m[t].playingTicks += 1;
      // Swarm phase edges (pure phase detection, independent of the style).
      if (attackPhase(s, t, findHole(s, t)) === 'swarm') {
        if (tick - lastSwarmTick[t] > SWARM_MERGE) m[t].swarms += 1;
        lastSwarmTick[t] = tick;
      }
    }
    const poss = possessionOf(s);
    if (poss) {
      m[poss].possessionTicks += 1;
      const d = depthOf(poss, s.ball.position.x);
      const gain = d - prevBallDepth[poss];
      if (holder === poss && gain > 0) {
        m[poss].progressTotal += gain;
        if (Math.abs(s.ball.position.y - 270) > WING_BAND) m[poss].progressWing += gain;
      }
    }
    for (const t of TEAMS) prevBallDepth[t] = depthOf(t, s.ball.position.x);

    // Possession spells and turnovers (carrier changes team).
    const carrier = s.athletes.find((a) => a.id === s.ball.carrierId);
    if (carrier && carrier.team !== holder) {
      // The ball changed hands: a turnover in the previous holder's own third if that is where it last was.
      if (holder && lastCarrier && lastCarrier.team === holder && lastCarrier.depth < OWN_THIRD) m[holder].ownThirdTurnovers += 1;
      holder = carrier.team;
      spell = { team: carrier.team, start: tick, startDepth: depthOf(carrier.team, carrier.position.x) };
    }
    if (carrier) lastCarrier = { team: carrier.team, depth: depthOf(carrier.team, carrier.position.x) };

    for (const t of TEAMS) {
      const shots = s.stats[t].shots;
      if (shots > lastShots[t]) {
        // A shot released by this team: a counter if its spell began in its own half and is recent.
        if (spell && spell.team === t && spell.startDepth < COUNTER_START_DEPTH && tick - spell.start <= COUNTER_WINDOW) {
          m[t].counterShots += 1;
          m[t].counterTicks += tick - spell.start;
          if (tick - spell.start <= FAST_BREAK_TICKS) m[t].fastBreaks += 1;
        }
        lastShots[t] = shots;
      }
      const passes = s.stats[t].passes;
      if (passes > lastPasses[t]) {
        if (carrierBefore && carrierBefore.team === t && s.ball.intendedReceiverId !== null) {
          const to = s.athletes.find((a) => a.id === s.ball.intendedReceiverId);
          if (to && depthOf(t, to.position.x) < depthOf(t, carrierBefore.position.x) - 10) m[t].backPasses += 1;
        }
        lastPasses[t] = passes;
      }
    }
  }
  for (const t of TEAMS) {
    m[t].goalsFor = s.score[t];
    m[t].goalsAgainst = s.score[t === 'home' ? 'away' : 'home'];
    m[t].shots = s.stats[t].shots;
    m[t].passes = s.stats[t].passes;
    m[t].completedPasses = s.stats[t].completedPasses;
  }
  return { home: m.home, away: m.away, score: { ...s.score }, ticks: tick };
}

export type StyleCell = {
  level: Difficulty;
  home: AiStyle;
  away: AiStyle;
  matches: number;
  wdl: { w: number; d: number; l: number };
  home_: TeamMetrics;
  away_: TeamMetrics;
};

const addMetrics = (a: TeamMetrics, b: TeamMetrics): TeamMetrics => {
  const out = { ...a };
  for (const k of Object.keys(a) as (keyof TeamMetrics)[]) out[k] = a[k] + b[k];
  return out;
};

/** `seeds` per preset (so `seeds * presets` matches) with the same seeds for every cell. */
export function runStyleCell(level: Difficulty, home: AiStyle, away: AiStyle, seeds: number, baseSeed = 7000): StyleCell {
  const cell: StyleCell = { level, home, away, matches: 0, wdl: { w: 0, d: 0, l: 0 }, home_: empty(), away_: empty() };
  for (const preset of PRESETS) {
    for (let k = 0; k < seeds; k += 1) {
      const r = runStyleMatch(preset, level, baseSeed + k * 13, { home, away });
      cell.matches += 1;
      cell.home_ = addMetrics(cell.home_, r.home);
      cell.away_ = addMetrics(cell.away_, r.away);
      if (r.score.home > r.score.away) cell.wdl.w += 1;
      else if (r.score.home === r.score.away) cell.wdl.d += 1;
      else cell.wdl.l += 1;
    }
  }
  return cell;
}

// ---- Report ----

/** Per-match means for one side of one or more cells. */
type Row = { label: string; matches: number; wdl: string; metrics: TeamMetrics };
const f = (v: number, n: number, d = 2): string => (n === 0 ? '-' : (v / n).toFixed(d));

function rowLine(r: Row): string {
  const m = r.metrics;
  const n = r.matches;
  const poss = m.playingTicks === 0 ? '-' : `${((100 * m.possessionTicks) / m.playingTicks).toFixed(0)}%`;
  const flank = m.progressTotal === 0 ? '-' : `${((100 * m.progressWing) / m.progressTotal).toFixed(0)}%`;
  const counter = m.counterShots === 0 ? '-' : `${(m.counterTicks / m.counterShots / 60).toFixed(1)} s`;
  return `| ${r.label} | ${n} | ${r.wdl} | ${f(m.goalsFor, n)} | ${f(m.goalsAgainst, n)} | ${f(m.shots, n, 1)} | ${poss} | ${f(m.completedPasses, n, 0)} | ${flank} | ${counter} (${f(m.counterShots, n, 1)}/m) | ${f(m.fastBreaks, n, 2)}/m | ${f(m.swarms, n, 1)} | ${f(m.ownThirdTurnovers, n, 1)} | ${f(m.backPasses, n, 1)} |`;
}

const wilsonHomeShare = (w: number, l: number): string => {
  const n = w + l;
  if (n === 0) return '-';
  const p = w / n;
  const z = 1.96;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return `${(100 * p).toFixed(1)}% (${(100 * (centre - half)).toFixed(1)}-${(100 * (centre + half)).toFixed(1)})`;
};

export type StyleCompareOptions = { levels?: readonly Difficulty[]; seeds?: number; baseSeed?: number; onCell?: (c: StyleCell) => void };

export type StyleComparison = { level: Difficulty; atkHome: StyleCell; atkAway: StyleCell; stdMirror: StyleCell; atkMirror: StyleCell };

export function runStyleComparison(opts: StyleCompareOptions = {}): StyleComparison[] {
  const levels = opts.levels ?? (['pro', 'allstar', 'legend'] as const);
  const seeds = opts.seeds ?? 150;
  const out: StyleComparison[] = [];
  for (const level of levels) {
    const run = (home: AiStyle, away: AiStyle): StyleCell => {
      const c = runStyleCell(level, home, away, seeds, opts.baseSeed);
      opts.onCell?.(c);
      return c;
    };
    out.push({
      level,
      atkHome: run('attacking', 'standard'),
      atkAway: run('standard', 'attacking'),
      stdMirror: run('standard', 'standard'),
      atkMirror: run('attacking', 'attacking'),
    });
  }
  return out;
}

const HEADER = [
  '| side | matches | W-D-L | goals for | goals against | shots | possession | completed passes | flank share of progress | turnover to shot (counters) | fast breaks (<= 3 s) | swarms | own-third turnovers | back passes |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
];

export function renderStyleComparison(all: readonly StyleComparison[], seeds: number): string {
  const lines: string[] = [];
  lines.push(`Attacking style vs standard at the same level, both sides of the court, ${seeds * PRESETS.length} matches per cell (${seeds} seeds x ${PRESETS.length} presets). Per-match means.`);
  for (const c of all) {
    const attackingMetrics = addMetrics(c.atkHome.home_, c.atkAway.away_);
    const standardMetrics = addMetrics(c.atkHome.away_, c.atkAway.home_);
    const aw = c.atkHome.wdl.w + c.atkAway.wdl.l;
    const ad = c.atkHome.wdl.d + c.atkAway.wdl.d;
    const al = c.atkHome.wdl.l + c.atkAway.wdl.w;
    const matches = c.atkHome.matches + c.atkAway.matches;
    lines.push('', `### ${c.level}`, '', ...HEADER);
    lines.push(rowLine({ label: 'attacking (v standard)', matches, wdl: `${aw}-${ad}-${al}`, metrics: attackingMetrics }));
    lines.push(rowLine({ label: 'standard (v attacking)', matches, wdl: `${al}-${ad}-${aw}`, metrics: standardMetrics }));
    const std = addMetrics(c.stdMirror.home_, c.stdMirror.away_);
    const atk = addMetrics(c.atkMirror.home_, c.atkMirror.away_);
    // A mirror cell has two sides per match: report per team (matches * 2).
    lines.push(rowLine({ label: 'standard (v standard)', matches: c.stdMirror.matches * 2, wdl: '-', metrics: std }));
    lines.push(rowLine({ label: 'attacking (v attacking)', matches: c.atkMirror.matches * 2, wdl: '-', metrics: atk }));
    lines.push(
      '',
      `Side bias, home share of decisive matches (95% Wilson): standard v standard ${wilsonHomeShare(c.stdMirror.wdl.w, c.stdMirror.wdl.l)}, ` +
        `attacking v attacking ${wilsonHomeShare(c.atkMirror.wdl.w, c.atkMirror.wdl.l)}, ` +
        `attacking as home ${c.atkHome.wdl.w}-${c.atkHome.wdl.d}-${c.atkHome.wdl.l} vs as away ${c.atkAway.wdl.l}-${c.atkAway.wdl.d}-${c.atkAway.wdl.w}.`,
    );
  }
  return lines.join('\n');
}

