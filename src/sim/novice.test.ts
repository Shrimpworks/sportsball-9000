import { describe, expect, it } from 'vitest';
import { buildCpuIntents } from '../game/ai';
import { PRESETS } from '../game/config';
import { createMatch, stepMatch } from '../game/match';
import type { Intent } from '../game/types';
import {
  checkTarget,
  KEYBOARD_DIRECTIONS,
  NOVICE_PRESETS,
  NOVICE_SKILLS,
  NoviceBot,
  renderNoviceMarkdown,
  runNoviceBatch,
  runNoviceMatch,
  summarizeAll,
  summarizeNovice,
  type NoviceMatch,
} from './novice';

const SEEDS = [3, 11, 29, 47];

describe('NoviceBot', () => {
  it('is deterministic: the same setup gives the same match, other seeds differ', () => {
    const setup = { preset: PRESETS[0]!, level: 'pro', seed: 7, skill: 'novice' } as const;
    expect(runNoviceMatch(setup)).toEqual(runNoviceMatch(setup));
    const results = SEEDS.map((seed) => runNoviceMatch({ ...setup, seed }));
    expect(new Set(results.map((r) => `${r.goalsFor}-${r.goalsAgainst}-${r.shots}-${r.possessionTicks}`)).size).toBeGreaterThan(1);
  });

  it.each(NOVICE_SKILLS)('%s only emits what a keyboard can: 8-way moves, boolean sprint, one tap, lagged', (skill) => {
    const preset = NOVICE_PRESETS[skill];
    const state = createMatch(PRESETS[0]!, { difficulty: { home: 'pro', away: 'amateur' }, seed: 5 });
    const bot = new NoviceBot(preset, 5);
    const dirs = new Set(KEYBOARD_DIRECTIONS.map((d) => `${d.x},${d.y}`).concat('0,0'));
    let firstAction = Infinity;
    let lastChange = -Infinity;
    let prev = '0,0';
    let minHold = Infinity;
    for (let t = 1; t <= 1800 && state.phase !== 'finished'; t += 1) {
      const intent = bot.intent(state);
      expect(dirs.has(`${intent.move.x},${intent.move.y}`)).toBe(true);
      expect(typeof intent.sprint).toBe('boolean');
      if (intent.action) {
        expect(['pass', 'shootOrCheck', 'switch']).toContain(intent.action);
        firstAction = Math.min(firstAction, t);
      }
      const key = `${intent.move.x},${intent.move.y}`;
      if (state.phase === 'playing' && key !== prev && prev !== '0,0' && key !== '0,0' && state.stoppageTicks === 0) {
        minHold = Math.min(minHold, t - lastChange);
      }
      if (key !== prev) lastChange = t;
      prev = key;
      stepMatch(state, intent, buildCpuIntents(state));
    }
    // No tap before a reaction lag has elapsed, and a direction is held for at least holdMin ticks
    // (stoppage resets and the first press excluded).
    expect(firstAction).toBeGreaterThanOrEqual(preset.reactionTicks);
    expect(minHold).toBeGreaterThanOrEqual(preset.holdMin);
  });

  it('lets go of every key and queues nothing during a goal stoppage', () => {
    const state = createMatch(PRESETS[0]!, { difficulty: { home: 'pro', away: 'rookie' }, seed: 1 });
    const bot = new NoviceBot(NOVICE_PRESETS.novice, 1);
    for (let t = 0; t < 30; t += 1) {
      bot.intent(state);
      stepMatch(state, { move: { x: 1, y: 0 } }, buildCpuIntents(state));
    }
    state.phase = 'goal';
    const idle: Intent = bot.intent(state);
    expect(idle.move).toEqual({ x: 0, y: 0 });
    expect(idle.action).toBeUndefined();
  });

  it('the regular preset reacts faster, shoots and checks more than the novice (same seeds)', () => {
    const run = (skill: 'novice' | 'regular') => SEEDS.map((seed) => runNoviceMatch({ preset: PRESETS[0]!, level: 'rookie', seed, skill }));
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const nov = run('novice');
    const reg = run('regular');
    expect(NOVICE_PRESETS.regular.reactionTicks).toBeLessThan(NOVICE_PRESETS.novice.reactionTicks);
    expect(mean(reg.map((m) => m.bot.shots))).toBeGreaterThan(mean(nov.map((m) => m.bot.shots)));
    expect(mean(reg.map((m) => m.goalsFor))).toBeGreaterThan(mean(nov.map((m) => m.goalsFor)));
  });

  it('reference drivers run: idle never acts, ai drives the human seat', () => {
    const idle = runNoviceMatch({ preset: PRESETS[0]!, level: 'rookie', seed: 2, skill: 'idle' });
    expect(idle.bot.shots + idle.bot.passes + idle.bot.checks).toBe(0);
    const ai = runNoviceMatch({ preset: PRESETS[0]!, level: 'rookie', seed: 2, skill: 'ai' });
    expect(ai.passes).toBeGreaterThan(5);
  });

  it('accepts away-profile overrides (tuning hook) and a batch is reproducible', () => {
    const base = { levels: ['rookie'] as const, skills: ['novice'] as const, presets: [PRESETS[0]!], seeds: 3 };
    const a = runNoviceBatch(base);
    expect(runNoviceBatch(base)).toEqual(a);
    expect(a).toHaveLength(3);
    const tuned = runNoviceBatch({ ...base, profileTable: { rookie: { reactionTicks: 40 } } });
    expect(tuned.map((m) => m.setup.profileOverride)).toEqual([{ reactionTicks: 40 }, { reactionTicks: 40 }, { reactionTicks: 40 }]);
  });
});

function fake(goalsFor: number, goalsAgainst: number): NoviceMatch {
  return {
    setup: { preset: PRESETS[0]!, level: 'pro', seed: 1, skill: 'novice' },
    goalsFor,
    goalsAgainst,
    shots: 4,
    shotsAgainst: 6,
    passes: 2,
    checks: 1,
    possessionTicks: 1500,
    oppPossessionTicks: 1500,
    bot: { shots: 2, passes: 1, checks: 0, carryTicks: 900, playingTicks: 5000 },
    ticks: 5400,
  };
}

describe('novice aggregation', () => {
  it('score% counts wins and half draws with a standard error', () => {
    const ms = [fake(2, 0), fake(0, 0), fake(0, 1), fake(1, 0)];
    const c = summarizeNovice(ms, 'pro', 'novice');
    expect(c.matches).toBe(4);
    expect([c.wins, c.draws, c.losses]).toEqual([2, 1, 1]);
    expect(c.scorePct.mean).toBeCloseTo(0.625, 10);
    // values 1, .5, 0, 1: sample SD / sqrt(4)
    const sd = Math.sqrt(((0.375) ** 2 * 2 + 0.125 ** 2 + 0.625 ** 2) / 3);
    expect(c.scorePct.se).toBeCloseTo(sd / 2, 10);
    expect(c.goalDiff.mean).toBeCloseTo(0.5, 10);
    expect(c.possessionPct.mean).toBeCloseTo(0.5, 10);
    expect(c.botCarryPct.mean).toBeCloseTo(0.18, 10);
  });

  it('flags a cell against its target with max(5 points, 2 SE) tolerance', () => {
    const cell = (wins: number, losses: number) =>
      summarizeNovice([...Array.from({ length: wins }, () => fake(1, 0)), ...Array.from({ length: losses }, () => fake(0, 1))], 'pro', 'novice');
    expect(checkTarget(cell(40, 60)).status).toBe('ok'); // 40% vs target 40%
    expect(checkTarget(cell(10, 90)).status).toBe('too hard');
    expect(checkTarget(cell(90, 10)).status).toBe('too easy');
    expect(checkTarget(cell(10, 90)).target).toBeCloseTo(0.4, 10);
  });

  it('renders every level, both skills and the caveat', () => {
    const ms = runNoviceBatch({ levels: ['rookie', 'legend'], presets: [PRESETS[0]!], seeds: 1 });
    const md = renderNoviceMarkdown(summarizeAll(ms, ['rookie', 'legend']), { seeds: 1, presets: 1, baseSeed: 1 });
    for (const needle of ['## novice', '## regular', '| rookie |', '| legend |', 'RELATIVE yardstick', '## Regular minus novice']) {
      expect(md).toContain(needle);
    }
  });
});
