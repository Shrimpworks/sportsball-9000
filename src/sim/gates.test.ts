import { describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { analyzeMatch } from './events';
import { evaluateGates, renderGates, renderWatchability, trackingOf, watchabilityOf, type Gate, type GateInputs, type GateReport } from './gates';

describe('gates', () => {
  const ms = [1, 2].map((seed) => analyzeMatch({ preset: PRESETS[0]!, difficulty: { home: 'pro', away: 'pro' }, seed }));

  it('tracking metrics are finite and in range', () => {
    const t = trackingOf(ms);
    expect(t.matches).toBe(2);
    expect(t.goalsPerMatch).toBe(ms.reduce((s, m) => s + m.score.home + m.score.away, 0) / 2);
    expect(t.buildOutStripPct).toBeGreaterThanOrEqual(0);
    expect(t.buildOutStripPct).toBeLessThanOrEqual(100);
    expect(t.carryStraightness).toBeGreaterThan(0);
    expect(t.carryStraightness).toBeLessThanOrEqual(1);
    expect(t.beeline).toBeGreaterThan(-1);
    expect(t.beeline).toBeLessThanOrEqual(1);
    expect(t.laneEntropy).toBeLessThanOrEqual(Math.log2(3) + 1e-9);
  });

  it('renders pass/fail and baseline deltas', () => {
    const t = trackingOf(ms);
    const report = {
      gates: [
        { name: 'a', tier: 'core', target: 'x', value: '1', pass: true },
        { name: 'b', tier: 'phase 1', target: 'y', value: '2', pass: false },
        { name: 'c', tier: 'phase 2', target: 'z', value: '3', pass: false },
      ],
      tracking: t,
      baseline: { ...t, shotsPerTeam: t.shotsPerTeam - 1 },
      batch: { matches: 0 },
      audit: { matches: 0, ticks: 0 },
      watch: watchabilityOf(ms),
    } as unknown as GateReport;
    const md = renderGates(report);
    expect(md).toContain('**Core gates: PASS. Phase 1 targets: FAIL. Phase 2 targets: 0/1 met.**');
    expect(md).toContain('### Watchability');
    expect(md).toContain('| field shots per team |');
    expect(md).toMatch(/\| field shots per team \| [\d.]+ \| [\d.]+ \| \+1\.0 \|/);
  });
});

describe('own-box metrics', () => {
  const turn = (zone: string, cause: string, gainerGoal: boolean) => ({ loser: 'home', zone, cause, gainerShot: gainerGoal, gainerGoal });
  const fake = {
    level: 'pro',
    score: { home: 1, away: 1 },
    stats: { home: { checks: 0 }, away: { checks: 0 } },
    turnovers: [
      turn('box', 'checked while carrying', true),
      turn('box', 'checked after receiving', false),
      turn('box', 'clearance lost', false),
      turn('box', 'pass intercepted', true),
      turn('defThird', 'checked while carrying', true),
      turn('midfield', 'checked while carrying', false),
    ],
    passes: [],
    shots: [],
    spells: [],
    carryStraightness: [],
    beeline: { sum: 0, n: 0 },
  };

  it('counts box turnovers, carried-and-stripped and the goal rate after them', () => {
    const t = trackingOf([fake as never]);
    expect(t.boxTurnoversPerTeam).toBe(4 / 2);
    expect(t.boxStrippedPerTeam).toBe(2 / 2);
    expect(t.goalAfterBoxTurnoverPct).toBe(50);
    expect(t.ownThirdTurnoversPerTeam).toBe(5 / 2);
    expect(t.goalAfterOwnThirdTurnoverPct).toBeCloseTo(60, 6);
  });

  it('renders the new rows', () => {
    const t = trackingOf([fake as never]);
    const md = renderGates({ gates: [], tracking: t, baseline: null, batch: { matches: 0 }, audit: { matches: 0, ticks: 0 }, watch: [] } as never);
    expect(md).toContain('own-box carried-and-stripped per team');
    expect(md).toContain('opp goal <= 5 s after own-box turnover');
  });
});

describe('evaluateGates', () => {
  const base = trackingOf([analyzeMatch({ preset: PRESETS[0]!, difficulty: { home: 'pro', away: 'pro' }, seed: 1 })]);
  const good = (): GateInputs => ({
    levels: ['pro', 'allstar', 'legend'],
    tracking: {
      ...base,
      goalsPerMatchByLevel: { pro: 4, allstar: 4.5, legend: 4.2 },
      goalsSeByLevel: { pro: 0.1, allstar: 0.12, legend: 0.15 },
      buildOutStripPct: 6,
      ownThirdTurnoversPerTeam: 1.5,
      shotsPerTeam: 7,
      boxStrippedPerTeam: 0.08,
      goalAfterBoxTurnoverPct: 18,
      goalAfterBoxTurnoverSePct: 3,
      laneEntropy: 1.1,
      centralEntryPct: 60,
      centralShotPct: 80,
      beeline: 0.75,
      zeroZeroPct: 8,
      blowoutPct: 5,
    },
    baseline: null,
    ordering: { allPairsMonotonic: true, headToHead: [{ ok: true } as never] },
    loosePct: 33,
    side: { homeWins: 50, awayWins: 48, homeShareCi: [0.4, 0.6] },
    audit: { byKind: { 'pickup tie': 4, 'action race': 2, other: 0 }, favored: { home: 3, away: 3 } },
    determinism: { replayOk: true, resumeOk: true, serializable: true, serializableError: null, replayDivergedAt: null, resumeDivergedAt: null },
  });
  const byName = (gs: Gate[], part: string) => gs.find((x) => x.name.includes(part))!;

  it('passes a healthy run and reports each mirror level', () => {
    const gs = evaluateGates(good());
    expect(gs.every((x) => x.pass !== false)).toBe(true);
    expect(byName(gs, 'allstar mirror').value).toBe('4.50 (SE 0.12)');
    expect(byName(gs, 'legend mirror').value).toBe('4.20 (SE 0.15)');
  });

  it('fails each core gate independently', () => {
    const cases: [string, (i: GateInputs) => void][] = [
      ['strength order', (i) => (i.ordering.allPairsMonotonic = false)],
      ['pro mirror', (i) => (i.tracking.goalsPerMatchByLevel.pro = 2.4)],
      ['allstar mirror', (i) => (i.tracking.goalsPerMatchByLevel.allstar = 5.2)],
      ['legend mirror', (i) => (i.tracking.goalsPerMatchByLevel.legend = 5.2)],
      ['loose ball', (i) => (i.loosePct = 40.5)],
      ['side balance', (i) => (i.side.homeShareCi = [0.52, 0.63])],
      ['mirror audit', (i) => (i.audit.byKind.other = 1)],
      ['determinism', (i) => (i.determinism.replayOk = false)],
      ['determinism', (i) => ((i.determinism.serializable = false), (i.determinism.resumeOk = false))],
      ['determinism', (i) => (i.determinism.resumeOk = false)],
    ];
    for (const [name, mutate] of cases) {
      const i = good();
      mutate(i);
      const gs = evaluateGates(i);
      expect(byName(gs, name).pass, name).toBe(false);
      expect(gs.filter((x) => x.pass === false)).toHaveLength(1);
      expect(byName(gs, name).tier).toBe('core');
    }
  });

  it('applies phase 1 targets', () => {
    const strip = good();
    strip.tracking.buildOutStripPct = 8.5;
    expect(byName(evaluateGates(strip), 'stripped').pass).toBe(false);
    expect(byName(evaluateGates(strip), 'stripped').tier).toBe('phase 1');
    const shots = good();
    shots.tracking.shotsPerTeam = 5.4;
    expect(byName(evaluateGates(shots), 'field shots').pass).toBe(false);
    shots.tracking.shotsPerTeam = 5.5;
    expect(byName(evaluateGates(shots), 'field shots').pass).toBe(true);
    expect(byName(evaluateGates(shots), 'field shots').value).toContain('aspiration 6: not met');
    shots.tracking.shotsPerTeam = 6.2;
    expect(byName(evaluateGates(shots), 'field shots').value).toContain('aspiration met');
  });

  it('applies each phase 2 target at its boundary', () => {
    const cases: [string, (t: GateInputs['tracking']) => void, (t: GateInputs['tracking']) => void][] = [
      ['own-third turnovers', (t) => (t.ownThirdTurnoversPerTeam = 1.81), (t) => (t.ownThirdTurnoversPerTeam = 1.8)],
      ['carried-and-stripped', (t) => (t.boxStrippedPerTeam = 0.101), (t) => (t.boxStrippedPerTeam = 0.1)],
      ['after own-box turnover', (t) => (t.goalAfterBoxTurnoverPct = 20.1), (t) => (t.goalAfterBoxTurnoverPct = 20)],
      ['lane entropy', (t) => (t.laneEntropy = 0.99), (t) => (t.laneEntropy = 1.0)],
      ['central-lane entries', (t) => (t.centralEntryPct = 78.1), (t) => (t.centralEntryPct = 78)],
      ['beeline', (t) => (t.beeline = 0.841), (t) => (t.beeline = 0.84)],
      ['0-0', (t) => (t.zeroZeroPct = 12.1), (t) => (t.zeroZeroPct = 12)],
      ['blowouts', (t) => (t.blowoutPct = 8.1), (t) => (t.blowoutPct = 8)],
    ];
    for (const [name, fail, pass] of cases) {
      const f = good();
      fail(f.tracking);
      const fg = evaluateGates(f);
      expect(byName(fg, name).pass, `${name} fail`).toBe(false);
      expect(byName(fg, name).tier).toBe('phase 2');
      expect(fg.filter((x) => x.pass === false)).toHaveLength(1);
      const p = good();
      pass(p.tracking);
      expect(byName(evaluateGates(p), name).pass, `${name} pass`).toBe(true);
    }
  });

  it('central-lane shots are tracking only, not a gate', () => {
    const i = good();
    i.tracking.centralShotPct = 99;
    const gs = evaluateGates(i);
    expect(gs.some((g) => g.name.includes('central-lane shots'))).toBe(false);
    expect(gs.every((g) => g.pass !== false)).toBe(true);
  });

  it('prints the box-goal SE and marks a miss within 1 SE as noise', () => {
    const i = good();
    i.tracking.goalAfterBoxTurnoverPct = 22.5;
    i.tracking.goalAfterBoxTurnoverSePct = 3;
    let g = byName(evaluateGates(i), 'after own-box turnover');
    expect(g.pass).toBe(false);
    expect(g.withinNoise).toBe(true);
    expect(g.value).toBe('22.5% (SE 3.0)');
    i.tracking.goalAfterBoxTurnoverPct = 24;
    g = byName(evaluateGates(i), 'after own-box turnover');
    expect(g.pass).toBe(false);
    expect(g.withinNoise).toBeUndefined();
    i.tracking.goalAfterBoxTurnoverPct = 19;
    expect(byName(evaluateGates(i), 'after own-box turnover').pass).toBe(true);
    const md = renderGates({ gates: [{ ...g, withinNoise: true }], tracking: i.tracking, baseline: null, batch: { matches: 0 }, audit: { matches: 0, ticks: 0 }, watch: [] } as never);
    expect(md).toContain('within noise');
  });

  it('reports the beeline aspiration next to the pass line', () => {
    const i = good();
    i.tracking.beeline = 0.82;
    const g = byName(evaluateGates(i), 'beeline');
    expect(g.pass).toBe(true);
    expect(g.target).toContain('aspiration 0.8');
    expect(g.value).toContain('aspiration 0.8: not met');
    i.tracking.beeline = 0.79;
    expect(byName(evaluateGates(i), 'beeline').value).toContain('aspiration met');
  });

  it('marks a goals failure that also fails on the baseline as pre-existing', () => {
    const i = good();
    i.tracking.goalsPerMatchByLevel.legend = 5.4;
    i.baseline = { ...base, goalsPerMatchByLevel: { pro: 3.6, allstar: 4.9, legend: 5.36 } };
    const g = byName(evaluateGates(i), 'legend mirror');
    expect(g.pass).toBe(false);
    expect(g.preExisting).toBe(true);
    i.baseline = { ...base, goalsPerMatchByLevel: { pro: 3.6, allstar: 4.9, legend: 4.8 } };
    expect(byName(evaluateGates(i), 'legend mirror').preExisting).toBeUndefined();
    expect(renderGates({ gates: [{ ...g }], tracking: i.tracking, baseline: null, batch: { matches: 0 }, audit: { matches: 0, ticks: 0 }, watch: [] } as never)).toContain('FAIL** (pre-existing on baseline)');
  });

  it('treats NaN metrics as failures, not passes', () => {
    const i = good();
    i.tracking.laneEntropy = NaN;
    i.tracking.beeline = NaN;
    const gs = evaluateGates(i);
    expect(byName(gs, 'lane entropy').pass).toBe(false);
    expect(byName(gs, 'beeline').pass).toBe(false);
  });
});

describe('scoreline and watchability metrics', () => {
  const m = (home: number, away: number, level = 'pro') =>
    ({ level, score: { home, away }, stats: { home: { checks: 0 }, away: { checks: 0 } }, turnovers: [], passes: [{}, {}], shots: [{}], spells: [{ ticks: 120 }], carryStraightness: [], beeline: { sum: 0, n: 0 } }) as never;

  it('counts 0-0, draws and blowouts', () => {
    const t = trackingOf([m(0, 0), m(1, 1), m(5, 0), m(2, 4), m(0, 5)]);
    expect(t.zeroZeroPct).toBe(20);
    expect(t.drawPct).toBe(40);
    expect(t.blowoutPct).toBe(40);
  });

  it('summarizes per level with a goals histogram', () => {
    const rows = watchabilityOf([m(0, 0), m(2, 1), m(9, 0), m(1, 1, 'allstar')]);
    const pro = rows.find((r) => r.level === 'pro')!;
    expect(pro.matches).toBe(3);
    expect(pro.possessionSeconds).toBe(2);
    expect(pro.totalGoalsHistogram).toHaveLength(9);
    expect(pro.totalGoalsHistogram[0]).toBeCloseTo(100 / 3, 6);
    expect(pro.totalGoalsHistogram[3]).toBeCloseTo(100 / 3, 6);
    expect(pro.totalGoalsHistogram[8]).toBeCloseTo(100 / 3, 6);
    expect(pro.blowoutPct).toBeCloseTo(100 / 3, 6);
    expect(rows.find((r) => r.level === 'allstar')!.drawPct).toBe(100);
    expect(renderWatchability(rows)).toContain('Share of matches by total goals');
  });
});
