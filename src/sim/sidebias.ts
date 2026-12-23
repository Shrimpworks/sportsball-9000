// Side-bias study (Worker D). Home always spawns left and attacks right; away spawns right and
// attacks left. A fair game gives mirror matches (same level both sides) equal outcomes per side.
//
// Experiments:
// - mirror: level L v L for every level x preset variant x seeds.
// - style swap: every preset is also run with its awayStyle flipped (press <-> compact), the only
//   behavioral difference between presets, so preset effects separate from side effects.
// - swapped levels: adjacent levels A v B and B v A; half the difference in the stronger side's
//   goal difference between the two orders is the home edge in goals.

import { DIFFICULTIES, GOAL_BOTTOM, GOAL_TOP, COURT, PRESETS } from '../game/config';
import type { Difficulty, MatchPreset, Team } from '../game/types';
import { auditMirror, type MirrorAudit } from './mirror';
import { DEFAULT_ENGINE, runMatch, seedList, wilson, type MatchRecord, type SimEngine } from './runner';

const TEAMS: readonly Team[] = ['home', 'away'];

export type SideBiasOptions = {
  levels?: readonly Difficulty[];
  presets?: readonly MatchPreset[];
  /** Seeds per (level, preset variant) mirror cell. */
  seeds?: number;
  /** Seeds per (pair, order, preset) in the swapped-level experiment. 0 skips it. */
  pairSeeds?: number;
  baseSeed?: number;
  /**
   * Also run every preset with awayStyle flipped. Off by default: the two shipped presets differ
   * only in awayStyle, so the flipped variants reproduce the other preset exactly.
   */
  styleSwap?: boolean;
  /** Also run every preset with home and away names/colors swapped (cosmetic identity swap). */
  nameSwap?: boolean;
  /** Mirror-audit this many pro v pro matches per preset (0 skips). */
  auditSeeds?: number;
  engine?: SimEngine;
  onMatch?: (done: number, total: number) => void;
};

export type SideBiasData = {
  mirror: MatchRecord[];
  swapped: MatchRecord[];
  /**
   * Identity swap check: mirror matches replayed with home/away names and colors swapped. Kept
   * out of the pooled statistics (they duplicate the originals when presentation is cosmetic).
   */
  identity: { matches: number; identical: number } | null;
  audit: MirrorAudit | null;
  presetIds: string[];
  levels: Difficulty[];
  seeds: number;
  pairSeeds: number;
  baseSeed: number;
};

/** Preset with home and away identities (names, colors) swapped; awayStyle kept. id gets `~swapped`. */
export function identitySwapped(p: MatchPreset): MatchPreset {
  return { ...p, id: `${p.id}~swapped`, home: { ...p.away }, away: { ...p.home } };
}

/** Preset with awayStyle flipped; id gets a `~style` suffix. */
export function styleSwapped(p: MatchPreset): MatchPreset {
  const awayStyle = p.awayStyle === 'press' ? 'compact' : 'press';
  return { ...p, id: `${p.id}~${awayStyle}`, awayStyle };
}

export function runSideBias(opts: SideBiasOptions = {}): SideBiasData {
  const levels = [...(opts.levels ?? DIFFICULTIES)];
  const base = opts.presets ?? PRESETS;
  const presets = base.flatMap((p) => [p, ...(opts.styleSwap ? [styleSwapped(p)] : [])]);
  const seedsN = opts.seeds ?? 60;
  const pairN = opts.pairSeeds ?? Math.ceil(seedsN / 2);
  const baseSeed = opts.baseSeed ?? 1;
  const seeds = seedList(seedsN, baseSeed);
  const pairSeeds = seedList(pairN, baseSeed + 1);
  const run = (preset: MatchPreset, home: Difficulty, away: Difficulty, seed: number): MatchRecord => {
    const t0 = performance.now();
    const result = runMatch({ preset, difficulty: { home, away }, seed }, opts.engine ? { engine: opts.engine } : {});
    return { home, away, presetId: preset.id, seed, result, wallMs: performance.now() - t0 };
  };

  const pairs: [Difficulty, Difficulty][] = [];
  for (let i = 0; i + 1 < levels.length; i += 1) pairs.push([levels[i]!, levels[i + 1]!]);
  const basePresets = [...base];
  const idCount = opts.nameSwap === false ? 0 : levels.length * basePresets.length * Math.min(seeds.length, 10);
  const total = levels.length * presets.length * seeds.length + pairs.length * 2 * basePresets.length * pairSeeds.length + idCount;
  let done = 0;
  const tick = () => opts.onMatch?.(++done, total);

  const mirror: MatchRecord[] = [];
  for (const level of levels) {
    for (const preset of presets) {
      for (const seed of seeds) {
        mirror.push(run(preset, level, level, seed));
        tick();
      }
    }
  }
  const swapped: MatchRecord[] = [];
  for (const [a, b] of pairs) {
    for (const preset of basePresets) {
      for (const seed of pairSeeds) {
        swapped.push(run(preset, a, b, seed));
        tick();
        swapped.push(run(preset, b, a, seed));
        tick();
      }
    }
  }
  let identity: SideBiasData['identity'] = null;
  if (opts.nameSwap !== false) {
    identity = { matches: 0, identical: 0 };
    const idSeeds = seeds.slice(0, Math.min(seeds.length, 10));
    const byKey = new Map(mirror.map((r) => [`${r.presetId}|${r.home}|${r.seed}`, r] as const));
    for (const level of levels) {
      for (const p of base) {
        for (const seed of idSeeds) {
          const r = run(identitySwapped(p), level, level, seed);
          tick();
          const orig = byKey.get(`${p.id}|${level}|${seed}`);
          identity.matches += 1;
          if (orig && JSON.stringify(orig.result.score) === JSON.stringify(r.result.score) && JSON.stringify(orig.result.stats) === JSON.stringify(r.result.stats)) {
            identity.identical += 1;
          }
        }
      }
    }
  }
  const auditN = opts.auditSeeds ?? 3;
  const audit =
    auditN > 0
      ? auditMirror(
          opts.engine ?? DEFAULT_ENGINE,
          seedList(auditN, baseSeed + 2).flatMap((seed) =>
            basePresets.map((preset) => ({ preset, difficulty: { home: 'pro' as const, away: 'pro' as const }, seed })),
          ),
        )
      : null;
  return {
    mirror,
    swapped,
    identity,
    audit,
    presetIds: presets.map((p) => p.id),
    levels,
    seeds: seedsN,
    pairSeeds: pairN,
    baseSeed,
  };
}

// ---------------------------------------------------------------------------
// Statistics

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 erf, |error| < 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** Two-sided p-value for a z score. */
export const twoSidedP = (z: number): number => 2 * (1 - normalCdf(Math.abs(z)));

/** Sign test (normal approximation, continuity corrected): `a` successes vs `b` failures, H0 p = 0.5. */
export function signTest(a: number, b: number): { z: number; p: number } {
  const n = a + b;
  if (n === 0) return { z: 0, p: 1 };
  const diff = Math.abs(a - b) - 1;
  const z = (Math.sign(a - b) * Math.max(diff, 0)) / Math.sqrt(n);
  return { z, p: twoSidedP(z) };
}

/** One-sample z on per-match values (H0 mean 0). */
export function meanTest(values: readonly number[]): { mean: number; sd: number; z: number; p: number; n: number } {
  const n = values.length;
  if (n < 2) return { mean: values[0] ?? 0, sd: 0, z: 0, p: 1, n };
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
  const z = sd > 0 ? mean / (sd / Math.sqrt(n)) : mean === 0 ? 0 : Infinity * Math.sign(mean);
  return { mean, sd, z, p: twoSidedP(z), n };
}

// ---------------------------------------------------------------------------
// Side summaries

export type SideSummary = {
  matches: number;
  homeWins: number;
  draws: number;
  awayWins: number;
  winTest: { z: number; p: number };
  goals: Record<Team, number>;
  goalDiff: ReturnType<typeof meanTest>;
  shots: Record<Team, number>;
  shotDiff: ReturnType<typeof meanTest>;
  /** Home share of carried ticks, per match, minus 0.5. */
  possession: ReturnType<typeof meanTest>;
  checks: Record<Team, number>;
  checkDiff: ReturnType<typeof meanTest>;
  loosePct: number;
  kickoffs: Record<Team | 'none', number>;
  kickoffTest: { z: number; p: number };
};

export function summarizeSides(records: readonly MatchRecord[]): SideSummary {
  const n = Math.max(records.length, 1);
  let hw = 0;
  let aw = 0;
  let loose = 0;
  let playing = 0;
  const goals = { home: 0, away: 0 };
  const shots = { home: 0, away: 0 };
  const checks = { home: 0, away: 0 };
  const kickoffs = { home: 0, away: 0, none: 0 };
  const gd: number[] = [];
  const sd: number[] = [];
  const cd: number[] = [];
  const poss: number[] = [];
  for (const r of records) {
    const { score, stats, probes } = r.result;
    if (score.home > score.away) hw += 1;
    else if (score.away > score.home) aw += 1;
    for (const t of TEAMS) {
      goals[t] += score[t];
      shots[t] += stats[t].shots;
      checks[t] += stats[t].checks;
    }
    gd.push(score.home - score.away);
    sd.push(stats.home.shots - stats.away.shots);
    cd.push(stats.home.checks - stats.away.checks);
    const carried = stats.home.possessionTicks + stats.away.possessionTicks;
    poss.push(carried > 0 ? stats.home.possessionTicks / carried - 0.5 : 0);
    loose += stats.looseTicks;
    playing += probes.playingTicks;
    kickoffs.home += probes.kickoffs.home;
    kickoffs.away += probes.kickoffs.away;
    kickoffs.none += probes.kickoffs.none;
  }
  const per = (o: Record<Team, number>) => ({ home: o.home / n, away: o.away / n });
  return {
    matches: records.length,
    homeWins: hw,
    draws: records.length - hw - aw,
    awayWins: aw,
    winTest: signTest(hw, aw),
    goals: per(goals),
    goalDiff: meanTest(gd),
    shots: per(shots),
    shotDiff: meanTest(sd),
    possession: meanTest(poss),
    checks: per(checks),
    checkDiff: meanTest(cd),
    loosePct: playing > 0 ? (100 * loose) / playing : 0,
    kickoffs,
    kickoffTest: signTest(kickoffs.home, kickoffs.away),
  };
}

/** Goal geography: lane where the ball crossed and where the scoring play started. */
export type GoalGeo = {
  total: number;
  /** Goal-mouth thirds by absolute y (top = small y). */
  lane: Record<Team, { top: number; middle: number; bottom: number }>;
  /** Origin half by absolute y. */
  originY: Record<Team, { top: number; bottom: number }>;
  /** Origin by absolute x: left or right half of the court. */
  originX: Record<Team, { left: number; right: number }>;
  /** Mean distance from the play's origin to the goal line attacked. */
  meanDepth: Record<Team, number>;
  own: Record<Team, number>;
  /** All goals: top-half origin vs bottom-half origin (y-mirror symmetry). */
  topBottomTest: { z: number; p: number };
};

export function goalGeography(records: readonly MatchRecord[]): GoalGeo {
  const third = (GOAL_BOTTOM - GOAL_TOP) / 3;
  const lane = { home: { top: 0, middle: 0, bottom: 0 }, away: { top: 0, middle: 0, bottom: 0 } };
  const originY = { home: { top: 0, bottom: 0 }, away: { top: 0, bottom: 0 } };
  const originX = { home: { left: 0, right: 0 }, away: { left: 0, right: 0 } };
  const depth = { home: 0, away: 0 };
  const count = { home: 0, away: 0 };
  const own = { home: 0, away: 0 };
  for (const r of records) {
    for (const g of r.result.probes.goals) {
      const t = g.team;
      count[t] += 1;
      if (g.y < GOAL_TOP + third) lane[t].top += 1;
      else if (g.y < GOAL_TOP + 2 * third) lane[t].middle += 1;
      else lane[t].bottom += 1;
      if (g.fromY < COURT.height / 2) originY[t].top += 1;
      else originY[t].bottom += 1;
      if (g.fromX < COURT.width / 2) originX[t].left += 1;
      else originX[t].right += 1;
      depth[t] += t === 'home' ? COURT.width - g.fromX : g.fromX;
      if (g.own) own[t] += 1;
    }
  }
  const top = originY.home.top + originY.away.top;
  const bottom = originY.home.bottom + originY.away.bottom;
  return {
    total: count.home + count.away,
    lane,
    originY,
    originX,
    meanDepth: { home: count.home ? depth.home / count.home : 0, away: count.away ? depth.away / count.away : 0 },
    own,
    topBottomTest: signTest(top, bottom),
  };
}

/** Home edge from swapped adjacent-level pairs: per (pair, preset, seed), half the home-order GD change. */
export type EdgeTest = ReturnType<typeof meanTest>;

export function swappedEdge(records: readonly MatchRecord[]): { pairs: { pair: string; edge: EdgeTest }[]; pooled: EdgeTest } {
  const key = (r: MatchRecord, a: Difficulty, b: Difficulty) => `${a}|${b}|${r.presetId}|${r.seed}`;
  const byKey = new Map<string, MatchRecord>();
  for (const r of records) byKey.set(key(r, r.home, r.away), r);
  const perPair = new Map<string, number[]>();
  const all: number[] = [];
  for (const r of records) {
    // Visit each (A home, B away) once and pair it with (B home, A away).
    if (DIFFICULTIES.indexOf(r.home) > DIFFICULTIES.indexOf(r.away)) continue;
    const twin = byKey.get(key(r, r.away, r.home));
    if (!twin) continue;
    // Home GD in each order; the level effect cancels, leaving 2 x home edge.
    const edge = ((r.result.score.home - r.result.score.away) + (twin.result.score.home - twin.result.score.away)) / 2;
    const label = `${r.home} v ${r.away}`;
    const list = perPair.get(label) ?? [];
    list.push(edge);
    perPair.set(label, list);
    all.push(edge);
  }
  return { pairs: [...perPair].map(([pair, edges]) => ({ pair, edge: meanTest(edges) })), pooled: meanTest(all) };
}

// ---------------------------------------------------------------------------
// Verdict and markdown

/** |z| at or above this on an outcome measure counts as a bias (p < 0.003, multiple tests). */
export const BIAS_Z = 3;
export const LEAN_Z = 2;

export type Verdict = { biased: boolean; lines: string[] };

export function verdict(data: SideBiasData): Verdict {
  const s = summarizeSides(data.mirror);
  const edge = swappedEdge(data.swapped).pooled;
  const measures: [string, number][] = [
    ['mirror win split', s.winTest.z],
    ['mirror goal difference', s.goalDiff.z],
    ...(edge.n > 1 ? ([['swapped-level home edge', edge.z]] as [string, number][]) : []),
  ];
  const lines: string[] = [];
  let biased = false;
  for (const [name, z] of measures) {
    const tag = Math.abs(z) >= BIAS_Z ? 'BIASED' : Math.abs(z) >= LEAN_Z ? 'lean' : 'no evidence';
    if (Math.abs(z) >= BIAS_Z) biased = true;
    lines.push(`${name}: z = ${fmtZ(z)} (${tag}${z > 0 ? ', favors home/left' : z < 0 ? ', favors away/right' : ''})`);
  }
  const kz = s.kickoffTest.z;
  lines.push(
    `kickoff first possession: home ${pct(s.kickoffs.home, s.kickoffs.home + s.kickoffs.away)}, z = ${fmtZ(kz)} (${Math.abs(kz) >= BIAS_Z ? 'BIASED' : Math.abs(kz) >= LEAN_Z ? 'lean' : 'no evidence'}; mechanism, not an outcome)`,
  );
  return { biased, lines };
}

const f2 = (v: number) => v.toFixed(2);
const f1 = (v: number) => v.toFixed(1);
const fmtZ = (z: number) => (Number.isFinite(z) ? `${z >= 0 ? '+' : ''}${z.toFixed(2)}` : String(z));
const pct = (a: number, n: number) => (n > 0 ? `${((100 * a) / n).toFixed(1)}%` : '-');
const fmtP = (p: number) => (p < 0.0001 ? '<0.0001' : p.toFixed(4));

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

function sideRow(label: string, s: SideSummary): string[] {
  return [
    label,
    String(s.matches),
    `${s.homeWins}-${s.draws}-${s.awayWins}`,
    pct(s.homeWins, s.matches),
    pct(s.awayWins, s.matches),
    (() => {
      const [lo, hi] = wilson(s.homeWins, s.homeWins + s.awayWins);
      return `${pct(s.homeWins, s.homeWins + s.awayWins)} (${(100 * lo).toFixed(1)}-${(100 * hi).toFixed(1)})`;
    })(),
    fmtZ(s.winTest.z),
    `${f2(s.goals.home)}-${f2(s.goals.away)}`,
    `${fmtZ(s.goalDiff.mean)} (z ${fmtZ(s.goalDiff.z)})`,
    `${f1(s.shots.home)}-${f1(s.shots.away)}`,
    f1(50 + 100 * s.possession.mean),
    `${f1(s.checks.home)}-${f1(s.checks.away)}`,
    f1(s.loosePct),
    `${pct(s.kickoffs.home, s.kickoffs.home + s.kickoffs.away)} (z ${fmtZ(s.kickoffTest.z)})`,
  ];
}

const SIDE_HEADER = [
  'cell', 'n', 'H-D-A', 'home win %', 'away win %', 'home share of decisive (95% Wilson CI)', 'win z', 'goals H-A', 'GD/match', 'shots H-A', 'home poss %', 'checks H-A', 'loose %', 'kickoff home',
];

export function renderSideBias(data: SideBiasData, extra?: string): string {
  const out: string[] = [];
  const s = summarizeSides(data.mirror);
  const v = verdict(data);
  out.push('## Side bias');
  out.push('');
  out.push(
    `Home spawns left and attacks right; away spawns right and attacks left. Mirror matches (same level both sides) over ${data.levels.length} levels x ${data.presetIds.length} preset variants x ${data.seeds} seeds = ${data.mirror.length} matches; preset variants: each shipped preset, plus with \`--style-swap\` the awayStyle flipped (\`~style\`). Swapped adjacent levels: ${data.swapped.length} matches (${data.pairSeeds} seeds per pair, order and preset). Generated by \`npm run sim -- --sidebias\`.`,
  );
  out.push('');
  out.push(`Tests: sign test on decisive mirror matches, one-sample z on per-match home-minus-away values; |z| >= ${BIAS_Z} = biased, >= ${LEAN_Z} = lean.`);
  out.push('');
  out.push(`**Verdict: ${v.biased ? 'BIASED' : 'no significant outcome bias'}.**`);
  out.push('');
  for (const line of v.lines) out.push(`- ${line}`);
  if (extra) {
    out.push('');
    out.push(extra);
  }
  out.push('');

  out.push('### Mirror matches');
  out.push('');
  const rows: string[][] = [sideRow('**all**', s)];
  for (const level of data.levels) rows.push(sideRow(level, summarizeSides(data.mirror.filter((r) => r.home === level))));
  for (const id of data.presetIds) rows.push(sideRow(id, summarizeSides(data.mirror.filter((r) => r.presetId === id))));
  out.push(table(SIDE_HEADER, rows));
  out.push('');
  out.push(`Effect sizes (all mirror matches): home win share of decisive ${pct(s.homeWins, s.homeWins + s.awayWins)}; GD ${fmtZ(s.goalDiff.mean)} goals/match (sd ${f2(s.goalDiff.sd)}, p ${fmtP(s.goalDiff.p)}); shots ${fmtZ(s.shotDiff.mean)}/match (z ${fmtZ(s.shotDiff.z)}); possession ${fmtZ(100 * s.possession.mean)} pts (z ${fmtZ(s.possession.z)}); checks ${fmtZ(s.checkDiff.mean)}/match (z ${fmtZ(s.checkDiff.z)}).`);
  out.push('');

  if (data.audit) {
    const a = data.audit;
    out.push('### Mechanism: mirror audit of the simulation step');
    out.push('');
    out.push(
      `Each tick of ${a.matches} pro v pro matches is also stepped as its mirror image (x -> ${COURT.width} - x, home <-> away, ids 1-5 <-> 6-10, mirrored intents). A side-fair \`stepMatch\` gives the mirrored result. Mismatches are ticks where resolution order, not play, decided the outcome.`,
    );
    out.push('');
    out.push(table(
      ['ticks', 'mismatched ticks', 'per match', 'pickup ties', 'action races', 'other', 'resolved for home', 'resolved for away'],
      [[
        String(a.ticks),
        String(a.mismatches),
        f1(a.mismatches / Math.max(a.matches, 1)),
        String(a.byKind['pickup tie']),
        String(a.byKind['action race']),
        String(a.byKind.other),
        String(a.favored.home),
        String(a.favored.away),
      ]],
    ));
    out.push('');
    if (a.examples.length > 0) {
      out.push('Examples:');
      out.push('');
      for (const e of a.examples.slice(0, 3)) out.push(`- ${e}`);
      out.push('');
    }
  }

  if (data.identity) {
    out.push('### Swapped presets (identity check)');
    out.push('');
    out.push(
      `Mirror matches replayed with home and away names and colors swapped (same awayStyle, same seeds): ${data.identity.identical}/${data.identity.matches} identical in score and every stat. ${data.identity.identical === data.identity.matches ? 'Preset identity has no effect on play; any skew is a side effect.' : '**Preset identity changes play.**'} The presets differ in play only by \`awayStyle\` (\`press\` in tide-vs-ember, \`compact\` in grove-vs-dusk), shown per preset above.`,
    );
    out.push('');
  }

  out.push('### Swapped levels');
  out.push('');
  out.push('Each adjacent pair is played in both home/away orders on the same seeds. Home edge = mean of (home GD in A v B + home GD in B v A) / 2, the level effect cancels.');
  out.push('');
  const edges = swappedEdge(data.swapped);
  out.push(table(
    ['pair', 'n pairs', 'home edge (goals)', 'z', 'p'],
    [
      ...edges.pairs.map((e) => [e.pair, String(e.edge.n), fmtZ(e.edge.mean), fmtZ(e.edge.z), fmtP(e.edge.p)]),
      ['**pooled**', String(edges.pooled.n), fmtZ(edges.pooled.mean), fmtZ(edges.pooled.z), fmtP(edges.pooled.p)],
    ],
  ));
  out.push('');

  out.push('### Goal geography (mirror matches)');
  out.push('');
  const g = goalGeography(data.mirror);
  out.push('Lane = goal-mouth third where the ball crossed (absolute y, top = small y). Origin = where the scoring play started. A mirror-fair game has the same distribution for both teams; top vs bottom tests up/down symmetry.');
  out.push('');
  const share = (...vals: number[]) => {
    const n = vals.reduce((x, y) => x + y, 0);
    return vals.map((x) => pct(x, n)).join(' / ');
  };
  out.push(table(
    ['scorer', 'goals', 'lane top / mid / bottom', 'origin top / bottom half', 'origin left / right half', 'mean origin depth', 'own goals'],
    TEAMS.map((t) => {
      const n = g.lane[t].top + g.lane[t].middle + g.lane[t].bottom;
      return [
        `${t} (scores ${t === 'home' ? 'right' : 'left'})`,
        String(n),
        share(g.lane[t].top, g.lane[t].middle, g.lane[t].bottom),
        share(g.originY[t].top, g.originY[t].bottom),
        share(g.originX[t].left, g.originX[t].right),
        f1(g.meanDepth[t]),
        String(g.own[t]),
      ];
    }),
  ));
  out.push('');
  out.push(`Goals into the right goal (home): ${g.lane.home.top + g.lane.home.middle + g.lane.home.bottom}; into the left goal (away): ${g.lane.away.top + g.lane.away.middle + g.lane.away.bottom}. Top vs bottom origin, all goals: z ${fmtZ(g.topBottomTest.z)}.`);
  out.push('');
  return out.join('\n');
}
