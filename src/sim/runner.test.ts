import { describe, expect, it } from 'vitest';
import { buildCpuIntents, type CpuOptions } from '../game/ai';
import { DIFFICULTIES, DIFFICULTY_PROFILES, MATCH_TICKS, PRESETS } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { Difficulty, Intent, MatchSetup, MatchState } from '../game/types';
import { renderConsole, renderMarkdown } from './report';
import {
  checkOrdering,
  DEFAULT_ENGINE,
  healthFlags,
  runBatch,
  runMatch,
  LOOSE_CAUSES,
  LOOSE_ENDS,
  seedList,
  summarizeGlobal,
  type SimEngine,
} from './runner';

const preset = PRESETS[0]!;
const setup: MatchSetup = { preset, difficulty: { home: 'rookie', away: 'legend' }, seed: 12345 };

describe('runMatch', () => {
  it('is deterministic: the same setup gives an identical result and replay', () => {
    const a = runMatch(setup, { replayEvery: 30 });
    const b = runMatch(setup, { replayEvery: 30 });
    expect(b).toEqual(a);
    expect(a.timedOut).toBe(false);
    expect(a.ticks).toBeGreaterThanOrEqual(MATCH_TICKS);
  });

  it('attributes every loose tick to exactly one loose spell', () => {
    const { stats, probes } = runMatch({ ...setup, preset: PRESETS[1]! });
    let ticks = 0;
    for (const c of LOOSE_CAUSES) for (const e of LOOSE_ENDS) ticks += probes.loose[c][e].ticks;
    expect(ticks).toBe(stats.looseTicks);
    expect(probes.loose.kickoff['own-field'].spells + probes.loose.kickoff['opp-field'].spells).toBeGreaterThan(0);
  });

  it('drives the match like the browser spectate loop and never mutates state outside stepMatch', () => {
    let snapshot = '';
    let steps = 0;
    let state: MatchState | null = null;
    const engine: SimEngine = {
      createMatch(p, s) {
        state = createMatch(p, s);
        snapshot = JSON.stringify(state);
        return state;
      },
      buildCpuIntents(s, opts) {
        expect(s).toBe(state);
        expect(opts.controlHome).toBe(true);
        expect(JSON.stringify(s)).toBe(snapshot);
        const intents = buildCpuIntents(s, opts);
        expect(JSON.stringify(s)).toBe(snapshot);
        return intents;
      },
      stepMatch(s, human: Intent, cpu) {
        expect(JSON.stringify(s)).toBe(snapshot);
        // The controlled athlete's AI intent is the human intent.
        expect(human).toEqual(cpu.get(s.controlledId.home!) ?? { move: { x: 0, y: 0 } });
        stepMatch(s, human, cpu);
        steps += 1;
        snapshot = JSON.stringify(s);
      },
    };
    const result = runMatch(setup, { engine });
    expect(result.ticks).toBe(steps);
    expect(result.score).toEqual(state!.score);
    expect(result.stats).toEqual(state!.stats);
    // Results are copies, not live references into the state.
    expect(result.stats).not.toBe(state!.stats);
  });

  it('records compact replay frames from kickoff to the final whistle', () => {
    const { replay, score, ticks } = runMatch(setup, { replayEvery: 60 });
    expect(replay).toBeDefined();
    const r = replay!;
    expect(r.athletes.map((a) => a.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(r.frames.every((f) => f.length === 7 + 2 * 10)).toBe(true);
    expect(r.frames[0]![0]).toBe(0);
    const last = r.frames.at(-1)!;
    expect(last[0]).toBe(ticks);
    expect(last[1]).toBe(2); // finished
    expect([last[2], last[3]]).toEqual([score.home, score.away]);
    expect(r.final).toEqual(score);
  });
});

describe('seedList', () => {
  it('is reproducible and distinct', () => {
    expect(seedList(5, 9)).toEqual(seedList(5, 9));
    expect(new Set(seedList(50, 1)).size).toBe(50);
    expect(seedList(3, 1)).not.toEqual(seedList(3, 2));
  });
});

// A fast fake engine: matches end after a few steps; the stronger level scores more.
function fakeEngine(goals: (home: Difficulty, away: Difficulty, seed: number) => [number, number]): SimEngine {
  return {
    createMatch: DEFAULT_ENGINE.createMatch,
    buildCpuIntents: () => new Map(),
    stepMatch(s) {
      s.tick += 1;
      s.stats.looseTicks += 1;
      s.stats.home.shots += 1;
      s.stats.away.checks += 1;
      s.stats.home.possessionTicks += 1;
      s.stats.away.possessionTicks += 1;
      for (const a of s.athletes) a.position = { x: a.position.x + 5, y: a.position.y };
      if (s.tick >= 3) {
        const [h, a] = goals(s.difficulty.home, s.difficulty.away, s.seed);
        s.score = { home: h, away: a };
        s.phase = 'finished';
      }
    },
  };
}

const rank = (d: Difficulty) => DIFFICULTIES.indexOf(d);

describe('runBatch and aggregation', () => {
  it('runs every ordered level pair x preset x seed and passes the ordering check when strength is monotonic', () => {
    const engine = fakeEngine((h, a, seed) => [rank(h) + (seed % 2), rank(a)]);
    let clock = 0;
    const records = runBatch({ seeds: 2, engine, now: () => (clock += 5) });
    expect(records).toHaveLength(5 * 5 * PRESETS.length * 2);
    expect(records.every((r) => r.wallMs === 5)).toBe(true);
    const ordering = checkOrdering(records, DIFFICULTIES);
    expect(ordering.overallMonotonic).toBe(true);
    expect(ordering.allPairsMonotonic).toBe(true);
    const g = summarizeGlobal(records);
    expect(g.loosePct).toBeCloseTo(100);
    expect(g.meanWallMs).toBe(5);
    const flags = healthFlags(records, DIFFICULTIES).map((f) => f.message);
    expect(flags.some((m) => m.includes('not monotonic') || m.includes('does not out-point'))).toBe(false);
    expect(flags.some((m) => m.startsWith('loose ball'))).toBe(true);
    expect(flags.some((m) => m.includes('no passes'))).toBe(true);
  });

  it('flags a non-monotonic pair and seed-independent scores', () => {
    // pro beats allstar; scores ignore the seed.
    const swap = (d: Difficulty) => (d === 'pro' ? 3 : d === 'allstar' ? 2 : rank(d));
    const records = runBatch({ seeds: 2, engine: fakeEngine((h, a) => [swap(h), swap(a)]) });
    const ordering = checkOrdering(records, DIFFICULTIES);
    expect(ordering.allPairsMonotonic).toBe(false);
    expect(ordering.headToHead.find((x) => x.stronger === 'allstar' && x.weaker === 'pro')!.ok).toBe(false);
    const messages = healthFlags(records, DIFFICULTIES).map((f) => f.message);
    expect(messages).toContain('allstar does not out-point pro head-to-head (0 vs 24 pts, GD -8)');
    expect(messages.some((m) => m.startsWith('same score on every seed in 50/50'))).toBe(true);
  });

  it('merges profileTable overrides over the config profiles per side', () => {
    const seen: CpuOptions[] = [];
    const base = fakeEngine(() => [0, 0]);
    const engine: SimEngine = { ...base, buildCpuIntents: (_s, opts) => (seen.push(opts), new Map()) };
    runBatch({ seeds: 1, levels: ['rookie', 'legend'], presets: [preset], engine, profileTable: { rookie: { reactionTicks: 12 } } });
    const rookieHome = seen.find((o) => o.profiles?.home?.reactionTicks === 12)!;
    expect(rookieHome.profiles!.home).toEqual({ ...DIFFICULTY_PROFILES.rookie, reactionTicks: 12 });
    expect(seen.some((o) => o.profiles?.away?.reactionTicks === DIFFICULTY_PROFILES.legend.reactionTicks)).toBe(true);
    expect(seen.every((o) => o.controlHome)).toBe(true);
  });

  it('renders the markdown report and console summary', () => {
    const records = runBatch({ seeds: 1, levels: ['rookie', 'legend'], engine: fakeEngine((h, a) => [rank(h), rank(a)]) });
    const meta = { levels: ['rookie', 'legend'] as Difficulty[], presetIds: PRESETS.map((p) => p.id), seeds: 1, baseSeed: 1 };
    const md = renderMarkdown(records, meta);
    expect(md).toContain('## W/D/L matrix');
    expect(md).toContain('| legend | 2-0-0 | 0-2-0 |');
    expect(md).toContain('## Head-to-head');
    expect(renderConsole(records, meta)).toContain('order overall PASS');
  });
});
