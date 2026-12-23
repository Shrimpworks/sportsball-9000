// Strategy analysis batch and report tables (Worker D). Mirror matches (same level both sides)
// for every level x preset x seed, instrumented by events.ts.

import { DIFFICULTIES, PRESETS, TICKS_PER_SECOND } from '../game/config';
import type { Difficulty, MatchPreset, Team } from '../game/types';
import { analyzeMatch, ZONES, type CounterEv, type Lane, type MatchEvents, type PassEv, type TurnCause, type Zone } from './events';
import { seedList } from './runner';

export type StrategyOptions = {
  levels?: readonly Difficulty[];
  presets?: readonly MatchPreset[];
  seeds?: number;
  baseSeed?: number;
  onMatch?: (done: number, total: number) => void;
};

export function runStrategy(opts: StrategyOptions = {}): MatchEvents[] {
  const levels = opts.levels ?? DIFFICULTIES;
  const presets = opts.presets ?? PRESETS;
  const seeds = seedList(opts.seeds ?? 60, opts.baseSeed ?? 1);
  const total = levels.length * presets.length * seeds.length;
  const out: MatchEvents[] = [];
  for (const level of levels) {
    for (const preset of presets) {
      for (const seed of seeds) {
        out.push(analyzeMatch({ preset, difficulty: { home: level, away: level }, seed }));
        opts.onMatch?.(out.length, total);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Formatting helpers

const f0 = (v: number) => (Number.isFinite(v) ? v.toFixed(0) : '-');
const f1 = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '-');
const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '-');
const pct = (a: number, n: number) => (n > 0 ? `${((100 * a) / n).toFixed(1)}%` : '-');
/** Mean and median skip non-finite values (e.g. unknown receiver geometry). */
const mean = (raw: readonly number[]) => {
  const xs = raw.filter(Number.isFinite);
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;
};
const median = (raw: readonly number[]) => {
  const xs = raw.filter(Number.isFinite);
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const count = <T>(xs: readonly T[], f: (x: T) => boolean) => xs.reduce((n, x) => n + (f(x) ? 1 : 0), 0);
const sec = (ticks: number) => ticks / TICKS_PER_SECOND;

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

/** Shannon entropy (bits) of a lane distribution; max log2(3) = 1.58. */
export function laneEntropy(lanes: readonly Lane[]): number {
  const n = lanes.length;
  if (!n) return NaN;
  let h = 0;
  for (const l of ['top', 'center', 'bottom'] as const) {
    const p = count(lanes, (x) => x === l) / n;
    if (p > 0) h -= p * Math.log2(p);
  }
  return h;
}

/** Pearson correlation. */
function corr(xs: readonly number[], ys: readonly number[]): number {
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i += 1) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

const TEAMS: readonly Team[] = ['home', 'away'];
const ZONE_ORDER: readonly Zone[] = ['box', 'defThird', 'midfield', 'attThird'];
const ZONE_LABEL: Record<Zone, string> = {
  box: 'own box',
  defThird: 'rest of def third',
  midfield: 'midfield',
  attThird: 'attacking third',
};
const CAUSES: readonly TurnCause[] = [
  'checked while carrying',
  'checked after receiving',
  'pass intercepted',
  'clearance lost',
  'shot lost',
  'loose-ball fight',
];
const isDefensive = (p: PassEv) => p.zone === 'box' || p.zone === 'defThird';

// ---------------------------------------------------------------------------
// Report

export type StrategyMeta = { levels: readonly Difficulty[]; presetIds: readonly string[]; seeds: number; source?: string };

export function renderStrategyData(all: readonly MatchEvents[], meta: StrategyMeta): string {
  const out: string[] = [];
  const teamMatches = (ms: readonly MatchEvents[]) => ms.length * 2;
  const byLevel = (l: Difficulty) => all.filter((m) => m.level === l);
  const rowsByLevel = (f: (ms: readonly MatchEvents[], label: string) => string[]) => [
    ...meta.levels.map((l) => f(byLevel(l), l)),
    f(all, '**all**'),
  ];

  out.push(`Data: ${all.length} mirror matches (same level both sides), ${meta.levels.length} levels x ${meta.presetIds.length} presets (${meta.presetIds.join(', ')}) x ${meta.seeds} seeds, AI vs AI with \`controlHome: true\`. Per-team numbers are per team per match.${meta.source ? ` Source: ${meta.source}.` : ''}`);
  out.push('');
  out.push(`Zones are relative to the team in question: own box = within ${ZONES.boxDepth} units of the own goal line and ${ZONES.boxHalfHeight} of the goal center line; defensive third = depth <= ${f0(ZONES.defThird)}; attacking third = depth >= ${f0(ZONES.attThird)}. Follow-up window ${sec(ZONES.followTicks)} s; counter = possession won in own half and a shot within ${sec(ZONES.counterTicks)} s without losing it.`);
  out.push('');

  // ---- (e) Overview ----
  out.push('### Overview: tempo, possession, checking');
  out.push('');
  out.push(table(
    ['level', 'goals', 'shots', 'clearances', 'passes c/a', 'checks', 'check attempts (success)', 'turnovers', 'by check', 'loose %', 'team possession (s)', 'carry (s)'],
    rowsByLevel((ms, label) => {
      const tm = teamMatches(ms);
      const goals = ms.reduce((s, m) => s + m.score.home + m.score.away, 0);
      const shots = ms.reduce((s, m) => s + m.shots.length, 0);
      const clears = ms.reduce((s, m) => s + m.clearances.length, 0);
      const passes = ms.flatMap((m) => m.passes);
      const checks = ms.reduce((s, m) => s + m.stats.home.checks + m.stats.away.checks, 0);
      const attempts = ms.reduce((s, m) => s + m.checkAttempts.home + m.checkAttempts.away, 0);
      const turns = ms.flatMap((m) => m.turnovers);
      const byCheck = count(turns, (t) => t.cause.startsWith('checked'));
      const loose = ms.reduce((s, m) => s + m.stats.looseTicks, 0);
      const play = ms.reduce((s, m) => s + m.playingTicks, 0);
      const spells = ms.flatMap((m) => m.spells.map((x) => x.ticks));
      const carries = ms.flatMap((m) => m.carryTicks);
      return [
        label,
        f2(goals / tm),
        f1(shots / tm),
        f1(clears / tm),
        `${f1(count(passes, (p) => p.outcome === 'complete') / tm)}/${f1(passes.length / tm)}`,
        f1(checks / tm),
        `${f1(attempts / tm)} (${pct(checks, attempts)})`,
        f1(turns.length / tm),
        pct(byCheck, turns.length),
        f1((100 * loose) / Math.max(play, 1)),
        f2(sec(mean(spells))),
        f2(sec(mean(carries))),
      ];
    }),
  ));
  out.push('');

  // Funnel
  out.push('Possession funnel (team possession spells, from first carry to the opponent\'s first carry):');
  out.push('');
  out.push(table(
    ['level', 'spells/team', 'reach midfield', 'reach attacking third', 'end in a shot', 'ended by turnover'],
    rowsByLevel((ms, label) => {
      const sp = ms.flatMap((m) => m.spells);
      return [
        label,
        f1(sp.length / teamMatches(ms)),
        pct(count(sp, (x) => x.reachedMid), sp.length),
        pct(count(sp, (x) => x.reachedAtt), sp.length),
        pct(count(sp, (x) => x.shot), sp.length),
        pct(count(sp, (x) => x.end === 'turnover'), sp.length),
      ];
    }),
  ));
  out.push('');

  // ---- (a) Turnovers by zone ----
  out.push('### (a) Turnovers by zone and what followed');
  out.push('');
  out.push('Zone = where the losing team last had control (pass release point, check point, clearance point). Shot/goal = by the team that won the ball, within 5 s.');
  out.push('');
  const turns = all.flatMap((m) => m.turnovers);
  out.push(table(
    ['zone (loser)', 'turnovers/team', 'share', 'opp shot <= 5 s', 'opp goal <= 5 s'],
    ZONE_ORDER.map((z) => {
      const ts = turns.filter((t) => t.zone === z);
      return [ZONE_LABEL[z], f2(ts.length / teamMatches(all)), pct(ts.length, turns.length), pct(count(ts, (t) => t.gainerShot), ts.length), pct(count(ts, (t) => t.gainerGoal), ts.length)];
    }),
  ));
  out.push('');
  out.push('Own-box turnovers per level:');
  out.push('');
  out.push(table(
    ['level', 'box turnovers/team', 'opp goal <= 5 s after box turnover', 'opp goal <= 5 s after other turnovers', 'goals preceded by own-box turnover'],
    rowsByLevel((ms, label) => {
      const ts = ms.flatMap((m) => m.turnovers);
      const box = ts.filter((t) => t.zone === 'box');
      const rest = ts.filter((t) => t.zone !== 'box');
      const goals = ms.reduce((s, m) => s + m.score.home + m.score.away, 0);
      return [
        label,
        f2(box.length / teamMatches(ms)),
        pct(count(box, (t) => t.gainerGoal), box.length),
        pct(count(rest, (t) => t.gainerGoal), rest.length),
        pct(count(box, (t) => t.gainerGoal), goals),
      ];
    }),
  ));
  out.push('');
  out.push('Cause of turnovers by zone (share within zone):');
  out.push('');
  out.push(table(
    ['cause', ...ZONE_ORDER.map((z) => ZONE_LABEL[z]), 'opp goal <= 5 s (box only)'],
    CAUSES.map((c) => [
      c,
      ...ZONE_ORDER.map((z) => {
        const ts = turns.filter((t) => t.zone === z);
        return pct(count(ts, (t) => t.cause === c), ts.length);
      }),
      (() => {
        const ts = turns.filter((t) => t.zone === 'box' && t.cause === c);
        return ts.length ? `${pct(count(ts, (t) => t.gainerGoal), ts.length)} of ${ts.length}` : '-';
      })(),
    ]),
  ));
  out.push('');

  // ---- (b) Defensive passes vs clearances ----
  out.push('### (b) Build-out: passes from the own defensive third vs keeper clearances');
  out.push('');
  const passes = all.flatMap((m) => m.passes);
  const passRow = (label: string, ps: readonly PassEv[], tm: number) => [
    label,
    f2(ps.length / tm),
    f0(mean(ps.map((p) => p.targetDist))),
    pct(count(ps, (p) => p.nearestMate), ps.length),
    f0(median(ps.map((p) => p.oppToPasser))),
    f0(median(ps.map((p) => p.oppToReceiver))),
    f0(median(ps.filter((p) => Number.isFinite(p.oppToReceiverArrival)).map((p) => p.oppToReceiverArrival))),
    pct(count(ps, (p) => p.outcome === 'complete'), ps.length),
    pct(count(ps, (p) => p.outcome === 'intercepted'), ps.length),
    pct(count(ps, (p) => p.checkedAfterReceive), count(ps, (p) => p.outcome === 'complete')),
    pct(count(ps, (p) => p.lostSoon), ps.length),
    pct(count(ps, (p) => p.oppShot), ps.length),
  ];
  const PASS_HEADER = ['pass group', 'per team', 'length', 'to nearest mate', 'opp to passer (median)', 'opp to receiver at release', 'opp to receiver at arrival', 'complete', 'intercepted', 'receiver checked <= 1 s', 'lost <= 2 s', 'opp shot <= 5 s'];
  const tmAll = teamMatches(all);
  out.push(table(PASS_HEADER, [
    passRow('keeper outlet (box)', passes.filter((p) => p.passerRole === 'keeper'), tmAll),
    passRow('field, own box', passes.filter((p) => p.passerRole === 'field' && p.zone === 'box'), tmAll),
    passRow('field, rest of def third', passes.filter((p) => p.passerRole === 'field' && p.zone === 'defThird'), tmAll),
    passRow('field, midfield', passes.filter((p) => p.zone === 'midfield'), tmAll),
    passRow('field, attacking third', passes.filter((p) => p.zone === 'attThird'), tmAll),
  ]));
  out.push('');
  out.push('Defensive-third field passes by receiver space at release and by direction:');
  out.push('');
  const def = passes.filter((p) => p.passerRole === 'field' && isDefensive(p));
  out.push(table(PASS_HEADER, [
    passRow('receiver marked (< 60)', def.filter((p) => p.oppToReceiver < 60), tmAll),
    passRow('receiver 60-120 free', def.filter((p) => p.oppToReceiver >= 60 && p.oppToReceiver < 120), tmAll),
    passRow('receiver >= 120 free', def.filter((p) => p.oppToReceiver >= 120), tmAll),
    passRow('backward (gain < -20)', def.filter((p) => p.gain < -20), tmAll),
    passRow('lateral', def.filter((p) => p.gain >= -20 && p.gain <= 20), tmAll),
    passRow('forward (gain > 20)', def.filter((p) => p.gain > 20), tmAll),
    passRow('long (> 200)', def.filter((p) => p.targetDist > 200), tmAll),
  ]));
  out.push('');
  out.push('Keeper clearances (shootOrCheck release by a keeper):');
  out.push('');
  out.push(table(
    ['level', 'per team', 'own team collects', 'opponent collects', 'mean collect depth', 'opp shot <= 5 s', 'opp goal <= 5 s'],
    rowsByLevel((ms, label) => {
      const cs = ms.flatMap((m) => m.clearances);
      return [
        label,
        f2(cs.length / teamMatches(ms)),
        pct(count(cs, (c) => c.collector === 'own'), cs.length),
        pct(count(cs, (c) => c.collector === 'opp'), cs.length),
        f0(mean(cs.filter((c) => Number.isFinite(c.collectDepth)).map((c) => c.collectDepth))),
        pct(count(cs, (c) => c.oppShot), cs.length),
        pct(count(cs, (c) => c.oppGoal), cs.length),
      ];
    }),
  ));
  out.push('');
  out.push('Defensive-third field passes per level:');
  out.push('');
  out.push(table(
    PASS_HEADER,
    meta.levels.map((l) => {
      const ms = byLevel(l);
      return passRow(l, ms.flatMap((m) => m.passes).filter((p) => p.passerRole === 'field' && isDefensive(p)), teamMatches(ms));
    }),
  ));
  out.push('');

  // ---- (c) Counters ----
  out.push('### (c) Counter-attack shape');
  out.push('');
  out.push('Path = ball positions from the win to the shot. Ratio = path length / straight distance (1 = straight line). Direction changes = heading turns > 30 degrees between 10-tick samples. Lane = court third where the ball entered the attacking third.');
  out.push('');
  const counterRow = (label: string, cs: readonly CounterEv[], tm: number, shotsAll: number) => [
    label,
    f2(cs.length / tm),
    pct(cs.length, shotsAll),
    pct(count(cs, (c) => c.goal), cs.length),
    f2(sec(mean(cs.map((c) => c.ticks)))),
    f2(median(cs.map((c) => c.ratio))),
    f0(median(cs.map((c) => c.maxLateral))),
    f1(mean(cs.map((c) => c.directionChanges))),
    pct(count(cs, (c) => c.passes === 0), cs.length),
    f1(mean(cs.map((c) => c.passes))),
    `${pct(count(cs, (c) => c.lane === 'top'), cs.length)} / ${pct(count(cs, (c) => c.lane === 'center'), cs.length)} / ${pct(count(cs, (c) => c.lane === 'bottom'), cs.length)}`,
    f2(laneEntropy(cs.map((c) => c.lane))),
    f0(mean(cs.map((c) => c.shotDist))),
    f0(mean(cs.map((c) => c.shotAngle))),
    f1(mean(cs.map((c) => c.support))),
    f1(mean(cs.map((c) => c.blockers))),
  ];
  const COUNTER_HEADER = ['group', 'per team', 'share of shots', 'goal %', 'duration (s)', 'path ratio (median)', 'max lateral (median)', 'direction changes', 'solo (0 passes)', 'passes', 'lane top / center / bottom', 'lane entropy (max 1.58)', 'shot dist', 'shot angle', 'mates <= 200 at shot', 'blockers in shot cone'];
  out.push(table(COUNTER_HEADER, [
    ...meta.levels.map((l) => {
      const ms = byLevel(l);
      return counterRow(l, ms.flatMap((m) => m.counters), teamMatches(ms), ms.reduce((s, m) => s + m.shots.length, 0));
    }),
    counterRow('**all**', all.flatMap((m) => m.counters), tmAll, all.reduce((s, m) => s + m.shots.length, 0)),
    counterRow('solo only', all.flatMap((m) => m.counters).filter((c) => c.passes === 0), tmAll, all.reduce((s, m) => s + m.shots.length, 0)),
    counterRow('with passes', all.flatMap((m) => m.counters).filter((c) => c.passes > 0), tmAll, all.reduce((s, m) => s + m.shots.length, 0)),
  ]));
  out.push('');
  const shots = all.flatMap((m) => m.shots);
  const perMatchEntropy = all.map((m) => laneEntropy(m.counters.map((c) => c.lane))).filter(Number.isFinite);
  out.push(`Per-match counter lane entropy: mean ${f2(mean(perMatchEntropy))} bits over ${perMatchEntropy.length} matches with counters.`);
  out.push('');
  out.push('All field shots:');
  out.push('');
  out.push(table(
    ['group', 'shots', 'goal %', 'keeper holds', 'opp field blocks', 'mean dist', 'mean angle', 'lane top / center / bottom', 'angle <= 15', 'angle 15-35', 'angle > 35'],
    ([
      ['counter shots', shots.filter((s) => s.counter)],
      ['other shots', shots.filter((s) => !s.counter)],
      ['all', shots],
    ] as const).map(([label, xs]) => {
      return [
        label,
        String(xs.length),
        pct(count(xs, (s) => s.outcome === 'goal'), xs.length),
        pct(count(xs, (s) => s.outcome === 'keeper'), xs.length),
        pct(count(xs, (s) => s.outcome === 'opp field'), xs.length),
        f0(mean(xs.map((s) => s.dist))),
        f0(mean(xs.map((s) => s.angle))),
        `${pct(count(xs, (s) => s.lane === 'top'), xs.length)} / ${pct(count(xs, (s) => s.lane === 'center'), xs.length)} / ${pct(count(xs, (s) => s.lane === 'bottom'), xs.length)}`,
        pct(count(xs, (s) => s.angle <= 15), xs.length),
        pct(count(xs, (s) => s.angle > 15 && s.angle <= 35), xs.length),
        pct(count(xs, (s) => s.angle > 35), xs.length),
      ];
    }),
  ));
  out.push('');

  // ---- (d) Pass imbalance ----
  out.push('### (d) Pass imbalance, score state and checking');
  out.push('');
  const ratios = all.map((m) => {
    const h = m.stats.home.passes;
    const a = m.stats.away.passes;
    return Math.max(h, a) / Math.max(Math.min(h, a), 1);
  });
  const share = all.map((m) => m.stats.home.passes / Math.max(m.stats.home.passes + m.stats.away.passes, 1));
  const possShare = all.map((m) => m.stats.home.possessionTicks / Math.max(m.stats.home.possessionTicks + m.stats.away.possessionTicks, 1));
  const gd = all.map((m) => m.score.home - m.score.away);
  out.push(table(
    ['group', 'matches', 'passes/team', 'max/min pass ratio (median)', 'matches with ratio >= 2', 'corr(pass share, possession share)', 'corr(pass share, goal diff)'],
    [
      ...meta.presetIds.map((id) => {
        const idx = all.map((m, i) => (m.presetId === id ? i : -1)).filter((i) => i >= 0);
        const ms = idx.map((i) => all[i]!);
        return [
          id,
          String(ms.length),
          f1(ms.reduce((s, m) => s + m.stats.home.passes + m.stats.away.passes, 0) / teamMatches(ms)),
          f2(median(idx.map((i) => ratios[i]!))),
          pct(count(idx, (i) => ratios[i]! >= 2), idx.length),
          f2(corr(idx.map((i) => share[i]!), idx.map((i) => possShare[i]!))),
          f2(corr(idx.map((i) => share[i]!), idx.map((i) => gd[i]!))),
        ];
      }),
      ...meta.levels.map((l) => {
        const idx = all.map((m, i) => (m.level === l ? i : -1)).filter((i) => i >= 0);
        const ms = idx.map((i) => all[i]!);
        return [
          l,
          String(ms.length),
          f1(ms.reduce((s, m) => s + m.stats.home.passes + m.stats.away.passes, 0) / teamMatches(ms)),
          f2(median(idx.map((i) => ratios[i]!))),
          pct(count(idx, (i) => ratios[i]! >= 2), idx.length),
          f2(corr(idx.map((i) => share[i]!), idx.map((i) => possShare[i]!))),
          f2(corr(idx.map((i) => share[i]!), idx.map((i) => gd[i]!))),
        ];
      }),
    ],
  ));
  out.push('');
  out.push('Passes per minute of play by score state (team perspective):');
  out.push('');
  out.push(table(
    ['level', 'leading', 'level', 'trailing', 'time leading / level / trailing'],
    rowsByLevel((ms, label) => {
      const acc = { leading: { ticks: 0, passes: 0 }, level: { ticks: 0, passes: 0 }, trailing: { ticks: 0, passes: 0 } };
      for (const m of ms) for (const t of TEAMS) for (const k of ['leading', 'level', 'trailing'] as const) {
        acc[k].ticks += m.scoreState[t][k].ticks;
        acc[k].passes += m.scoreState[t][k].passes;
      }
      const perMin = (k: keyof typeof acc) => f1(acc[k].ticks > 0 ? (acc[k].passes * 60 * TICKS_PER_SECOND) / acc[k].ticks : NaN);
      const tot = acc.leading.ticks + acc.level.ticks + acc.trailing.ticks;
      return [label, perMin('leading'), perMin('level'), perMin('trailing'), `${pct(acc.leading.ticks, tot)} / ${pct(acc.level.ticks, tot)} / ${pct(acc.trailing.ticks, tot)}`];
    }),
  ));
  out.push('');
  return out.join('\n');
}
