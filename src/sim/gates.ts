// Release gates for strategy work (Worker D). `npm run sim -- --gates` runs:
//  1. the standard 5x5 level batch: strength order, loose-ball share, side balance;
//  2. instrumented pro, allstar and legend mirror matches: goals, shots, build-out and attack metrics;
//  3. a lockstep mirror audit of stepMatch: geometry/physics must be mirror-exact;
//  4. determinism: replay hashes, JSON-roundtrip resume and serializable state (multiplayer readiness).
// Tracking metrics are compared against a saved baseline (docs/gates-baseline.json).

import { PRESETS } from '../game/config';
import type { Difficulty, MatchPreset } from '../game/types';
import { analyzeMatch, ZONES, type MatchEvents } from './events';
import { auditMirror, type MirrorAudit } from './mirror';
import { checkOrdering, DEFAULT_ENGINE, runBatch, seedList, sideBalance, summarizeGlobal, type SideBalance } from './runner';
import { checkDeterminism, type DeterminismReport } from './determinism';
import { laneEntropy } from './strategy';

export const GATE_TARGETS = {
  goalsPerMatch: [3, 5] as const,
  maxLoosePct: 40,
  maxStripPct: 8,
  /** Hard gate; the aspiration is printed beside it (orchestrator, 2026-11-25). */
  minShotsPerTeam: 5.5,
  shotsAspiration: 6,
  /** Phase 2 targets (attack variety, box safety, scoreline realism). */
  phase2: {
    minLaneEntropy: 1.0,
    /** Entropy >= 1.0 already implies about <= 77% central when both wings are used. Central SHOTS are tracking-only: wing shots convert 4x worse. */
    maxCentralEntryPct: 78,
    /** Wing-lane shots convert 4x worse, so forcing a wide share would cost goals (lead, 2026-11-25). */
    maxCentralShotPct: 75,
    /** Pass line; the aspiration is reported alongside it. */
    maxBeeline: 0.84,
    beelineAspiration: 0.8,
    maxBoxStrippedPerTeam: 0.1,
    maxGoalAfterBoxTurnoverPct: 20,
    maxOwnThirdTurnoversPerTeam: 1.8,
    maxZeroZeroPct: 12,
    maxBlowoutPct: 8,
    /** A blowout is a final margin of at least this many goals. */
    blowoutMargin: 5,
  },
} as const;

/**
 * Seeds per preset for the instrumented mirror matches (x2 levels x2 presets = 160 matches).
 * At 20 seeds the goals-per-match gate for allstar read 4.97 against 4.55 on 300 matches: a gate
 * decided by noise should not guard a merge, so the default is 40 (SE about 0.15 goals).
 */
export const DEFAULT_MIRROR_SEEDS = 40;

export type GateOptions = {
  /** Seeds for the 5x5 batch. */
  batchSeeds?: number;
  /** Seeds per preset for the instrumented mirror levels. */
  mirrorSeeds?: number;
  mirrorLevels?: readonly Difficulty[];
  auditSeeds?: number;
  presets?: readonly MatchPreset[];
  baseSeed?: number;
  onProgress?: (label: string, done: number, total: number) => void;
};

/** Tracking metrics over the instrumented mirror matches (per team per match unless noted). */
export type Tracking = {
  matches: number;
  goalsPerMatch: number;
  goalsPerMatchByLevel: Record<string, number>;
  /** Standard error of the mean goals per match, per level (for edge calls near 3 and 5). */
  goalsSeByLevel: Record<string, number>;
  shotsPerTeam: number;
  passesPerTeam: number;
  checksPerTeam: number;
  ownThirdTurnoversPerTeam: number;
  /** Turnovers whose last control was inside the own box, per team. */
  boxTurnoversPerTeam: number;
  /** Own-box turnovers where the carrier was checked (while carrying or just after receiving), per team. */
  boxStrippedPerTeam: number;
  /** Opponent scores within 5 s of an own-box turnover. */
  goalAfterBoxTurnoverPct: number;
  /** Binomial standard error of that percentage, in points. */
  goalAfterBoxTurnoverSePct: number;
  /** Completed passes caught in the own half whose receiver is checked within 30 ticks. */
  buildOutStripPct: number;
  /** Opponent scores within 5 s of an own-third turnover. */
  goalAfterOwnThirdTurnoverPct: number;
  /** Share of all goals that came within 5 s of an own-third turnover. */
  goalsFromOwnThirdTurnoverShare: number;
  /** Entry lane into the attacking third, all possessions (bits, max 1.58). */
  laneEntropy: number;
  centralEntryPct: number;
  centralShotPct: number;
  /** Median displacement / path over carry runs. */
  carryStraightness: number;
  /** Mean cosine of carrier velocity to goal center in the opponent half. */
  beeline: number;
  possessionSeconds: number;
  /** Scoreline shape over the instrumented matches. */
  zeroZeroPct: number;
  drawPct: number;
  /** Final margin of at least GATE_TARGETS.phase2.blowoutMargin goals. */
  blowoutPct: number;
};

/** One row per level: how the matches read to a viewer. */
export type WatchRow = {
  level: string;
  matches: number;
  possessionSeconds: number;
  passesPerTeam: number;
  shotsPerTeam: number;
  goalsPerMatch: number;
  zeroZeroPct: number;
  drawPct: number;
  blowoutPct: number;
  /** Std dev of the final margin (home - away). */
  marginSd: number;
  /** Share of matches by total goals: 0..7 and 8+. */
  totalGoalsHistogram: number[];
};

export type Gate = {
  name: string;
  tier: 'core' | 'phase 1' | 'phase 2';
  target: string;
  value: string;
  pass: boolean | null;
  /** Fails the same way in the stored baseline (main before this work): not a regression. */
  preExisting?: boolean;
  /** Fails, but by no more than one standard error: a noisy call. */
  withinNoise?: boolean;
};

export type GateReport = {
  gates: Gate[];
  tracking: Tracking;
  baseline: Tracking | null;
  batch: { matches: number; loosePct: number; ordering: ReturnType<typeof checkOrdering>; side: SideBalance };
  audit: MirrorAudit;
  determinism: DeterminismReport;
  watch: WatchRow[];
};

const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const median = (xs: readonly number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function trackingOf(ms: readonly MatchEvents[]): Tracking {
  const tm = Math.max(ms.length * 2, 1);
  const goals = ms.reduce((s, m) => s + m.score.home + m.score.away, 0);
  const turns = ms.flatMap((m) => m.turnovers);
  const own = turns.filter((t) => t.zone === 'box' || t.zone === 'defThird');
  const box = turns.filter((t) => t.zone === 'box');
  const boxStripped = box.filter((t) => t.cause === 'checked while carrying' || t.cause === 'checked after receiving');
  const caught = ms.flatMap((m) => m.passes).filter((p) => p.outcome === 'complete' && p.catchDepth <= ZONES.half);
  const spells = ms.flatMap((m) => m.spells);
  const entries = spells.map((s) => s.entryLane).filter((l): l is NonNullable<typeof l> => l !== null);
  const shots = ms.flatMap((m) => m.shots);
  const beeSum = ms.reduce((s, m) => s + m.beeline.sum, 0);
  const beeN = ms.reduce((s, m) => s + m.beeline.n, 0);
  const levels = [...new Set(ms.map((m) => m.level))];
  const margin = (m: MatchEvents) => Math.abs(m.score.home - m.score.away);
  const n = Math.max(ms.length, 1);
  return {
    matches: ms.length,
    zeroZeroPct: (100 * ms.filter((m) => m.score.home + m.score.away === 0).length) / n,
    drawPct: (100 * ms.filter((m) => m.score.home === m.score.away).length) / n,
    blowoutPct: (100 * ms.filter((m) => margin(m) >= GATE_TARGETS.phase2.blowoutMargin).length) / n,
    goalsPerMatch: goals / Math.max(ms.length, 1),
    goalsPerMatchByLevel: Object.fromEntries(
      levels.map((l) => {
        const lm = ms.filter((m) => m.level === l);
        return [l, lm.reduce((s, m) => s + m.score.home + m.score.away, 0) / lm.length];
      }),
    ),
    goalsSeByLevel: Object.fromEntries(
      levels.map((l) => {
        const g = ms.filter((m) => m.level === l).map((m) => m.score.home + m.score.away);
        const mu = mean(g);
        return [l, g.length > 1 ? Math.sqrt(g.reduce((a, x) => a + (x - mu) ** 2, 0) / (g.length - 1) / g.length) : NaN];
      }),
    ),
    shotsPerTeam: shots.length / tm,
    passesPerTeam: ms.reduce((s, m) => s + m.passes.length, 0) / tm,
    checksPerTeam: ms.reduce((s, m) => s + m.stats.home.checks + m.stats.away.checks, 0) / tm,
    ownThirdTurnoversPerTeam: own.length / tm,
    boxTurnoversPerTeam: box.length / tm,
    boxStrippedPerTeam: boxStripped.length / tm,
    goalAfterBoxTurnoverPct: box.length ? (100 * box.filter((t) => t.gainerGoal).length) / box.length : NaN,
    goalAfterBoxTurnoverSePct: box.length
      ? 100 * Math.sqrt(((box.filter((t) => t.gainerGoal).length / box.length) * (1 - box.filter((t) => t.gainerGoal).length / box.length)) / box.length)
      : NaN,
    buildOutStripPct: caught.length ? (100 * caught.filter((p) => p.strip30).length) / caught.length : NaN,
    goalAfterOwnThirdTurnoverPct: own.length ? (100 * own.filter((t) => t.gainerGoal).length) / own.length : NaN,
    goalsFromOwnThirdTurnoverShare: goals ? (100 * own.filter((t) => t.gainerGoal).length) / goals : NaN,
    laneEntropy: laneEntropy(entries),
    centralEntryPct: entries.length ? (100 * entries.filter((l) => l === 'center').length) / entries.length : NaN,
    centralShotPct: shots.length ? (100 * shots.filter((s) => s.lane === 'center').length) / shots.length : NaN,
    carryStraightness: median(ms.flatMap((m) => m.carryStraightness)),
    beeline: beeN ? beeSum / beeN : NaN,
    possessionSeconds: mean(spells.map((s) => s.ticks)) / 60,
  };
}

export function watchabilityOf(ms: readonly MatchEvents[]): WatchRow[] {
  const levels = [...new Set(ms.map((m) => m.level))];
  return levels.map((level) => {
    const lm = ms.filter((m) => m.level === level);
    const n = Math.max(lm.length, 1);
    const tm = n * 2;
    const margins = lm.map((m) => m.score.home - m.score.away);
    const mm = mean(margins);
    const hist = Array.from({ length: 9 }, () => 0);
    for (const m of lm) hist[Math.min(m.score.home + m.score.away, 8)]! += 1;
    return {
      level,
      matches: lm.length,
      possessionSeconds: mean(lm.flatMap((m) => m.spells.map((x) => x.ticks))) / 60,
      passesPerTeam: lm.reduce((s, m) => s + m.passes.length, 0) / tm,
      shotsPerTeam: lm.reduce((s, m) => s + m.shots.length, 0) / tm,
      goalsPerMatch: lm.reduce((s, m) => s + m.score.home + m.score.away, 0) / n,
      zeroZeroPct: (100 * lm.filter((m) => m.score.home + m.score.away === 0).length) / n,
      drawPct: (100 * lm.filter((m) => m.score.home === m.score.away).length) / n,
      blowoutPct: (100 * lm.filter((m) => Math.abs(m.score.home - m.score.away) >= GATE_TARGETS.phase2.blowoutMargin).length) / n,
      marginSd: Math.sqrt(margins.reduce((s, x) => s + (x - mm) ** 2, 0) / Math.max(margins.length - 1, 1)),
      totalGoalsHistogram: hist.map((c) => (100 * c) / n),
    };
  });
}

export type GateInputs = {
  levels: readonly Difficulty[];
  tracking: Tracking;
  baseline: Tracking | null;
  ordering: Pick<ReturnType<typeof checkOrdering>, 'allPairsMonotonic' | 'headToHead'>;
  loosePct: number;
  side: Pick<SideBalance, 'homeWins' | 'awayWins' | 'homeShareCi'>;
  audit: Pick<MirrorAudit, 'byKind' | 'favored'>;
  determinism: Pick<DeterminismReport, 'replayOk' | 'resumeOk' | 'serializable' | 'serializableError' | 'replayDivergedAt' | 'resumeDivergedAt'>;
};

function boxGoalGate(t: Tracking, max: number): Gate {
  const v = t.goalAfterBoxTurnoverPct;
  const se = t.goalAfterBoxTurnoverSePct;
  const pass = Number.isFinite(v) && v <= max;
  const gate: Gate = {
    name: 'opp goal <= 5 s after own-box turnover',
    tier: 'phase 2',
    target: `<= ${max}%`,
    value: `${v.toFixed(1)}%${Number.isFinite(se) ? ` (SE ${se.toFixed(1)})` : ''}`,
    pass,
  };
  if (!pass && Number.isFinite(se) && v - max <= se) gate.withinNoise = true;
  return gate;
}

/** Pure gate evaluation: thresholds applied to measured values. */
export function evaluateGates(i: GateInputs): Gate[] {
  const { tracking: t, ordering, side, audit, levels, determinism: d } = i;
  const [glo, ghi] = GATE_TARGETS.goalsPerMatch;
  const p2 = GATE_TARGETS.phase2;
  const pct = (v: number) => `${v.toFixed(1)}%`;
  const le = (v: number, max: number) => Number.isFinite(v) && v <= max;
  const ge = (v: number, min: number) => Number.isFinite(v) && v >= min;
  const detail = [
    d.replayOk ? null : `replay diverged at tick ${d.replayDivergedAt}`,
    d.serializable ? null : `not serializable: ${d.serializableError}`,
    d.resumeOk || !d.serializable ? null : `resume diverged at tick ${d.resumeDivergedAt}`,
  ].filter(Boolean);
  const gates: Gate[] = [
    {
      name: 'strength order (all head-to-head pairs)',
      tier: 'core',
      target: '10/10',
      value: `${ordering.headToHead.filter((h) => h.ok).length}/${ordering.headToHead.length}`,
      pass: ordering.allPairsMonotonic,
    },
    ...levels.map((l): Gate => {
      const v = t.goalsPerMatchByLevel[l] ?? NaN;
      const se = t.goalsSeByLevel?.[l];
      const base = i.baseline?.goalsPerMatchByLevel?.[l];
      const pass = v >= glo && v <= ghi;
      const gate: Gate = {
        name: `goals per match, ${l} mirror`,
        tier: 'core',
        target: `${glo}-${ghi}`,
        value: `${v.toFixed(2)}${se !== undefined && Number.isFinite(se) ? ` (SE ${se.toFixed(2)})` : ''}`,
        pass,
      };
      if (!pass && base !== undefined && !(base >= glo && base <= ghi)) gate.preExisting = true;
      return gate;
    }),
    { name: 'loose ball', tier: 'core', target: `<= ${GATE_TARGETS.maxLoosePct}%`, value: pct(i.loosePct), pass: i.loosePct <= GATE_TARGETS.maxLoosePct },
    {
      name: 'side balance: home share of decisive, 95% Wilson CI',
      tier: 'core',
      target: 'includes 50%',
      value: `${pct((100 * side.homeWins) / Math.max(side.homeWins + side.awayWins, 1))} (${pct(100 * side.homeShareCi[0])}-${pct(100 * side.homeShareCi[1])})`,
      pass: side.homeShareCi[0] <= 0.5 && side.homeShareCi[1] >= 0.5,
    },
    {
      name: 'mirror audit: geometry/physics differences',
      tier: 'core',
      target: '0',
      value: `${audit.byKind.other} (ties ${audit.byKind['pickup tie'] + audit.byKind['action race']}, home ${audit.favored.home} / away ${audit.favored.away})`,
      pass: audit.byKind.other === 0,
    },
    {
      name: 'determinism: replay hashes, JSON resume, serializable state',
      tier: 'core',
      target: 'all identical',
      value: detail.length ? detail.join('; ') : 'identical',
      pass: d.replayOk && d.serializable && d.resumeOk,
    },
    {
      name: 'own-half receiver stripped <= 30 ticks',
      tier: 'phase 1',
      target: `<= ${GATE_TARGETS.maxStripPct}%`,
      value: pct(t.buildOutStripPct),
      pass: le(t.buildOutStripPct, GATE_TARGETS.maxStripPct),
    },
    {
      name: 'field shots per team',
      tier: 'phase 1',
      target: `>= ${GATE_TARGETS.minShotsPerTeam} (aspiration ${GATE_TARGETS.shotsAspiration})`,
      value: `${t.shotsPerTeam.toFixed(1)}${ge(t.shotsPerTeam, GATE_TARGETS.shotsAspiration) ? ' (aspiration met)' : ` (aspiration ${GATE_TARGETS.shotsAspiration}: not met)`}`,
      pass: ge(t.shotsPerTeam, GATE_TARGETS.minShotsPerTeam),
    },
    {
      name: 'own-third turnovers per team',
      tier: 'phase 2',
      target: `<= ${p2.maxOwnThirdTurnoversPerTeam}`,
      value: t.ownThirdTurnoversPerTeam.toFixed(2),
      pass: le(t.ownThirdTurnoversPerTeam, p2.maxOwnThirdTurnoversPerTeam),
    },
    {
      name: 'own-box carried-and-stripped per team',
      tier: 'phase 2',
      target: `<= ${p2.maxBoxStrippedPerTeam}`,
      value: t.boxStrippedPerTeam.toFixed(3),
      pass: le(t.boxStrippedPerTeam, p2.maxBoxStrippedPerTeam),
    },
    boxGoalGate(t, p2.maxGoalAfterBoxTurnoverPct),
    {
      name: 'attacking-third entry lane entropy (bits)',
      tier: 'phase 2',
      target: `>= ${p2.minLaneEntropy}`,
      value: t.laneEntropy.toFixed(2),
      pass: ge(t.laneEntropy, p2.minLaneEntropy),
    },
    {
      name: 'central-lane entries',
      tier: 'phase 2',
      target: `<= ${p2.maxCentralEntryPct}%`,
      value: pct(t.centralEntryPct),
      pass: le(t.centralEntryPct, p2.maxCentralEntryPct),
    },
    {
      name: 'beeline cosine in opponent half',
      tier: 'phase 2',
      target: `<= ${p2.maxBeeline} (aspiration ${p2.beelineAspiration})`,
      value: `${t.beeline.toFixed(3)}${le(t.beeline, p2.beelineAspiration) ? ' (aspiration met)' : ` (aspiration ${p2.beelineAspiration}: not met)`}`,
      pass: le(t.beeline, p2.maxBeeline),
    },
    {
      name: '0-0 matches (mirror)',
      tier: 'phase 2',
      target: `<= ${p2.maxZeroZeroPct}%`,
      value: pct(t.zeroZeroPct),
      pass: le(t.zeroZeroPct, p2.maxZeroZeroPct),
    },
    {
      name: `blowouts, margin >= ${p2.blowoutMargin} (mirror)`,
      tier: 'phase 2',
      target: `<= ${p2.maxBlowoutPct}%`,
      value: pct(t.blowoutPct),
      pass: le(t.blowoutPct, p2.maxBlowoutPct),
    },
  ];
  return gates;
}

export function runGates(opts: GateOptions = {}, baseline: Tracking | null = null): GateReport {
  const presets = opts.presets ?? PRESETS;
  const baseSeed = opts.baseSeed ?? 1;
  const levels = opts.mirrorLevels ?? (['pro', 'allstar', 'legend'] as const);

  // 1. Standard batch.
  const records = runBatch({
    seeds: opts.batchSeeds ?? 6,
    baseSeed,
    presets,
    onMatch: (d, t) => opts.onProgress?.('batch', d, t),
  });
  const g = summarizeGlobal(records);
  const ordering = checkOrdering(records, ['rookie', 'amateur', 'pro', 'allstar', 'legend']);
  const side = sideBalance(records);

  // 2. Instrumented mirrors.
  const seeds = seedList(opts.mirrorSeeds ?? DEFAULT_MIRROR_SEEDS, baseSeed + 3);
  const ms: MatchEvents[] = [];
  const total = levels.length * presets.length * seeds.length;
  for (const level of levels) {
    for (const preset of presets) {
      for (const seed of seeds) {
        ms.push(analyzeMatch({ preset, difficulty: { home: level, away: level }, seed }));
        opts.onProgress?.('mirror', ms.length, total);
      }
    }
  }
  const tracking = trackingOf(ms);

  // 3. Mirror audit.
  const audit = auditMirror(
    DEFAULT_ENGINE,
    seedList(opts.auditSeeds ?? 2, baseSeed + 2).flatMap((seed) =>
      presets.map((preset) => ({ preset, difficulty: { home: 'pro' as const, away: 'pro' as const }, seed })),
    ),
  );

  // 4. Determinism (replay hashes, JSON resume).
  const determinism = checkDeterminism({ preset: presets[0]!, difficulty: { home: 'pro', away: 'allstar' }, seed: baseSeed });

  const gates = evaluateGates({
    levels,
    tracking,
    baseline,
    ordering,
    loosePct: g.loosePct,
    side,
    audit,
    determinism,
  });
  return {
    gates,
    tracking,
    baseline,
    batch: { matches: records.length, loosePct: g.loosePct, ordering, side },
    audit,
    determinism,
    watch: watchabilityOf(ms),
  };
}

const TRACK_ROWS: { key: keyof Tracking; label: string; digits: number; unit?: string }[] = [
  { key: 'goalsPerMatch', label: 'goals per match', digits: 2 },
  { key: 'shotsPerTeam', label: 'field shots per team', digits: 1 },
  { key: 'passesPerTeam', label: 'passes per team', digits: 1 },
  { key: 'checksPerTeam', label: 'checks per team', digits: 1 },
  { key: 'possessionSeconds', label: 'team possession (s)', digits: 2 },
  { key: 'ownThirdTurnoversPerTeam', label: 'own-third turnovers per team', digits: 2 },
  { key: 'boxTurnoversPerTeam', label: 'own-box turnovers per team', digits: 2 },
  { key: 'boxStrippedPerTeam', label: 'own-box carried-and-stripped per team', digits: 3 },
  { key: 'goalAfterBoxTurnoverPct', label: 'opp goal <= 5 s after own-box turnover', digits: 1, unit: '%' },
  { key: 'buildOutStripPct', label: 'own-half receiver stripped <= 30 ticks', digits: 1, unit: '%' },
  { key: 'goalAfterOwnThirdTurnoverPct', label: 'opp goal <= 5 s after own-third turnover', digits: 1, unit: '%' },
  { key: 'goalsFromOwnThirdTurnoverShare', label: 'share of goals after own-third turnover', digits: 1, unit: '%' },
  { key: 'laneEntropy', label: 'attacking-third entry lane entropy (bits, max 1.58)', digits: 2 },
  { key: 'centralEntryPct', label: 'central-lane entries', digits: 1, unit: '%' },
  { key: 'centralShotPct', label: 'central-lane shots', digits: 1, unit: '%' },
  { key: 'carryStraightness', label: 'carry straightness (median, 1 = straight)', digits: 3 },
  { key: 'beeline', label: 'beeline cosine in opponent half', digits: 3 },
  { key: 'zeroZeroPct', label: '0-0 matches', digits: 1, unit: '%' },
  { key: 'drawPct', label: 'draws', digits: 1, unit: '%' },
  { key: 'blowoutPct', label: `blowouts (margin >= ${GATE_TARGETS.phase2.blowoutMargin})`, digits: 1, unit: '%' },
];

/** How the matches read to a viewer, per level (mirror matches). */
export function renderWatchability(rows: readonly WatchRow[]): string {
  const f1 = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '-');
  const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '-');
  const out: string[] = ['### Watchability', ''];
  out.push('Mirror matches per level. Possession = mean team possession spell. Margin SD = std dev of the final goal difference.');
  out.push('');
  out.push('| level | matches | possession (s) | passes/team | shots/team | goals | 0-0 | draws | blowouts | margin SD |');
  out.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rows) {
    out.push(`| ${r.level} | ${r.matches} | ${f2(r.possessionSeconds)} | ${f1(r.passesPerTeam)} | ${f1(r.shotsPerTeam)} | ${f2(r.goalsPerMatch)} | ${f1(r.zeroZeroPct)}% | ${f1(r.drawPct)}% | ${f1(r.blowoutPct)}% | ${f2(r.marginSd)} |`);
  }
  out.push('');
  out.push('Share of matches by total goals:');
  out.push('');
  out.push('| level | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8+ |');
  out.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of rows) out.push(`| ${r.level} | ${r.totalGoalsHistogram.map((v) => `${f1(v)}%`).join(' | ')} |`);
  out.push('');
  return out.join('\n');
}

export function renderGates(r: GateReport, source?: string): string {
  const out: string[] = [];
  const status = (g: Gate) => (g.pass === null ? 'n/a' : g.pass ? 'PASS' : g.preExisting ? '**FAIL** (pre-existing on baseline)' : g.withinNoise ? '**FAIL** (within noise: 1 SE of target)' : '**FAIL**');
  const core = r.gates.filter((g) => g.tier === 'core');
  const coreOk = core.every((g) => g.pass !== false);
  const tierOk = (tier: Gate['tier']) => r.gates.filter((g) => g.tier === tier).every((g) => g.pass !== false);
  const p2Fails = r.gates.filter((g) => g.tier === 'phase 2' && g.pass === false).length;
  const p2Total = r.gates.filter((g) => g.tier === 'phase 2').length;
  out.push('## Gates');
  out.push('');
  out.push(
    `Generated by \`npm run sim -- --gates\`. Batch: ${r.batch.matches} matches (5x5 levels x presets x seeds). Instrumented: ${r.tracking.matches} mirror matches (${Object.keys(r.tracking.goalsPerMatchByLevel).join(', ')}). Mirror audit: ${r.audit.matches} pro matches, ${r.audit.ticks} ticks.${source ? ` Source: ${source}.` : ''}`,
  );
  out.push('');
  out.push(
    `**Core gates: ${coreOk ? 'PASS' : 'FAIL'}. Phase 1 targets: ${tierOk('phase 1') ? 'PASS' : 'FAIL'}. Phase 2 targets: ${p2Total - p2Fails}/${p2Total} met.**`,
  );
  out.push('');
  out.push('| gate | tier | target | value | status |');
  out.push('| --- | --- | --- | --- | --- |');
  for (const g of r.gates) out.push(`| ${g.name} | ${g.tier} | ${g.target} | ${g.value} | ${status(g)} |`);
  out.push('');
  out.push('### Tracking metrics');
  out.push('');
  out.push(r.baseline ? 'Against the saved baseline (`docs/gates-baseline.json`).' : 'No baseline saved; run with `--save-baseline` on the reference tree.');
  out.push('');
  out.push('| metric | baseline | now | change |');
  out.push('| --- | --- | --- | --- |');
  for (const row of TRACK_ROWS) {
    const now = r.tracking[row.key] as number;
    const base = r.baseline ? (r.baseline[row.key] as number) : NaN;
    const fmt = (v: number) => (Number.isFinite(v) ? `${v.toFixed(row.digits)}${row.unit ?? ''}` : '-');
    const change = Number.isFinite(base) && Number.isFinite(now) ? `${now - base >= 0 ? '+' : ''}${(now - base).toFixed(row.digits)}${row.unit === '%' ? ' pts' : ''}` : '-';
    out.push(`| ${row.label} | ${fmt(base)} | ${fmt(now)} | ${change} |`);
  }
  out.push('');
  out.push(renderWatchability(r.watch));
  return out.join('\n');
}
