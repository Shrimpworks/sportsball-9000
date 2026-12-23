// Headless AI-vs-AI batch sim (Worker D). See src/sim/runner.ts.
//
//   npm run sim                                   full 5x5 round-robin, 6 seeds, writes docs/sim-report.md
//   npm run sim -- --seeds 10 --levels rookie,pro,legend --out /tmp/report.md
//   npm run sim -- --quick                        2 seeds, prints only (pass --out to also write)
//   npm run sim -- --quick --profiles /tmp/p.json  sweep: {"rookie":{"reactionTicks":12},...} merged over config
//   npm run sim -- --sidebias                     home/away side-bias study, splices a section into docs/sim-report.md
//   npm run sim -- --gates                        release gates + tracking metrics vs docs/gates-baseline.json
//   npm run sim -- --novice                      novice-human stand-in vs each AI level, writes docs/novice-baseline.md (+ .json)
//   npm run sim -- --replay --home pro --away legend --preset tide-vs-ember --seed 7 --every 4 --replay-out /tmp/r.json

import { DIFFICULTIES, PRESETS } from '../src/game/config';
import { AI_STYLES, isAiStyle, type AiStyle } from '../src/game/ai-style';
import type { Difficulty } from '../src/game/types';
import { renderConsole, renderMarkdown } from '../src/sim/report';
import { runBatch, runMatch, seedList, type BatchOptions } from '../src/sim/runner';
import { TUNING } from '../src/game/match';
import { DEFAULT_MIRROR_SEEDS, renderGates, runGates, type Tracking } from '../src/sim/gates';
import { renderStrategyData, runStrategy } from '../src/sim/strategy';
import { renderStyleComparison, runStyleComparison } from '../src/sim/styles';
import {
  NOVICE_SKILLS,
  REFERENCE_DRIVERS,
  renderNoviceConsole,
  renderNoviceMarkdown,
  runNoviceBatch,
  summarizeAll,
  type DriverId,
} from '../src/sim/novice';
import { renderSideBias, runSideBias, summarizeSides, verdict } from '../src/sim/sidebias';

// The project has no @types/node; type the few Node APIs used here locally and load them via
// process.getBuiltinModule (available in all supported Node versions).
type NodeProcess = {
  argv: string[];
  stdout: { write(s: string): void };
  stderr: { write(s: string): void; isTTY?: boolean };
  exit(code: number): never;
  getBuiltinModule(id: 'node:fs'): {
    writeFileSync(path: string, data: string): void;
    readFileSync(path: string, encoding: 'utf8'): string;
    existsSync(path: string): boolean;
  };
  getBuiltinModule(id: 'node:child_process'): { execSync(cmd: string, opts: { encoding: 'utf8' }): string };
};
const process = (globalThis as unknown as { process: NodeProcess }).process;
const { writeFileSync, readFileSync, existsSync } = process.getBuiltinModule('node:fs');
const { execSync } = process.getBuiltinModule('node:child_process');

type Args = Map<string, string | true>;

function parseArgs(argv: readonly string[]): Args {
  const args: Args = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const [key, inline] = a.slice(2).split('=', 2) as [string, string | undefined];
    if (inline !== undefined) args.set(key, inline);
    else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--')) args.set(key, argv[++i]!);
    else args.set(key, true);
  }
  return args;
}

const str = (args: Args, key: string): string | undefined => {
  const v = args.get(key);
  return typeof v === 'string' ? v : undefined;
};

function int(args: Args, key: string, fallback: number): number {
  const v = str(args, key);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${key} must be a non-negative integer, got ${v}`);
  return n;
}

function level(name: string): Difficulty {
  if (!(DIFFICULTIES as readonly string[]).includes(name)) {
    throw new Error(`unknown level ${name}; expected one of ${DIFFICULTIES.join(', ')}`);
  }
  return name as Difficulty;
}

function preset(id: string) {
  const p = PRESETS.find((x) => x.id === id);
  if (!p) throw new Error(`unknown preset ${id}; expected one of ${PRESETS.map((x) => x.id).join(', ')}`);
  return p;
}

function gitSource(): string | undefined {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf8' }).trim();
    const sha = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain -- src', { encoding: 'utf8' }).trim() ? ' (+ uncommitted src changes)' : '';
    return `${branch} @ ${sha}${dirty}`;
  } catch {
    return undefined;
  }
}

function noviceMode(args: Args): void {
  const quick = args.has('quick');
  const levels = str(args, 'levels')?.split(',').map((s) => level(s.trim())) ?? [...DIFFICULTIES];
  const known: readonly string[] = [...NOVICE_SKILLS, ...REFERENCE_DRIVERS];
  const skills = (str(args, 'skills')?.split(',').map((s) => s.trim()) ?? [...NOVICE_SKILLS, ...(args.has('no-reference') || quick ? [] : REFERENCE_DRIVERS)]).map((s) => {
    if (!known.includes(s)) throw new Error(`unknown skill ${s}; expected one of ${known.join(', ')}`);
    return s as DriverId;
  });
  const presets = str(args, 'presets')?.split(',').map((s) => preset(s.trim())) ?? [...PRESETS];
  // --seeds = seeds per (level, skill, preset): 30 x 2 presets = 60 matches per cell, 600 for the full table.
  const seeds = int(args, 'seeds', quick ? 4 : 30);
  const baseSeed = int(args, 'base-seed', int(args, 'seed', 1));
  // Only the canonical full run (no narrowing or tuning flags) refreshes the committed baseline; tuning and
  // partial runs print only, unless --out is given, so the file they are compared against is never overwritten.
  const custom = ['quick', 'profiles', 'levels', 'skills', 'presets', 'seeds', 'base-seed', 'seed', 'no-reference'].some((k) => args.has(k));
  const out = str(args, 'out') ?? (custom ? undefined : 'docs/novice-baseline.md');
  const profilesPath = str(args, 'profiles');
  const profileTable = profilesPath ? (JSON.parse(readFileSync(profilesPath, 'utf8')) as Partial<Record<Difficulty, Record<string, number>>>) : undefined;
  for (const key of Object.keys(profileTable ?? {})) level(key);
  const total = levels.length * skills.length * presets.length * seeds;
  const tty = process.stderr.isTTY;
  const matches = runNoviceBatch({
    levels,
    skills,
    presets,
    seeds,
    baseSeed,
    ...(profileTable ? { profileTable } : {}),
    onMatch: (done) => {
      if (tty) process.stderr.write(`\r${done}/${total} matches`);
    },
  });
  if (tty) process.stderr.write('\n');
  const cells = summarizeAll(matches, levels, skills);
  const source = gitSource();
  const meta = { seeds, presets: presets.length, baseSeed, ...(source ? { source } : {}), ...(profilesPath ? { note: `Away profile overrides from \`${profilesPath}\`: \`${JSON.stringify(profileTable)}\`.` } : {}) };
  console.log(renderNoviceConsole(cells));
  if (out) {
    writeFileSync(out, renderNoviceMarkdown(cells, meta));
    writeFileSync(out.replace(/\.md$/, '') + '.json', JSON.stringify({ meta, cells }, null, 1) + '\n');
    console.error(`wrote ${out} and ${out.replace(/\.md$/, '')}.json`);
  }
}

/** `--style S` sets both sides; `--home-style` / `--away-style` override one (dev/internal AI styles). */
function cliStyles(args: Args): Partial<Record<'home' | 'away', AiStyle>> | undefined {
  const pick = (key: string): AiStyle | undefined => {
    const v = str(args, key);
    if (v === undefined) return undefined;
    if (!isAiStyle(v)) throw new Error(`unknown AI style ${v}; expected one of ${AI_STYLES.join(', ')}`);
    return v;
  };
  const both = pick('style');
  const home = pick('home-style') ?? both;
  const away = pick('away-style') ?? both;
  if (!home && !away) return undefined;
  return { ...(home ? { home } : {}), ...(away ? { away } : {}) };
}

/** `--style-compare`: attacking style vs standard at the same level (dev/internal), see docs/ai-styles.md. */
function styleCompareMode(args: Args): void {
  const levels = str(args, 'levels')?.split(',').map((x) => level(x.trim())) ?? (['pro', 'allstar', 'legend'] as Difficulty[]);
  const seeds = int(args, 'seeds', 150);
  const out = str(args, 'out');
  const tty = process.stderr.isTTY;
  let done = 0;
  const all = runStyleComparison({
    levels,
    seeds,
    onCell: () => {
      done += 1;
      if (tty) process.stderr.write(`\rcell ${done}/${levels.length * 4}`);
    },
  });
  if (tty) process.stderr.write('\n');
  const md = renderStyleComparison(all, seeds);
  console.log(md);
  if (out) {
    writeFileSync(out, md + '\n');
    console.log(`\nwrote ${out}`);
  }
}

function replayMode(args: Args): void {
  const home = level(str(args, 'home') ?? 'pro');
  const away = level(str(args, 'away') ?? 'pro');
  const p = preset(str(args, 'preset') ?? PRESETS[0]!.id);
  const seed = str(args, 'seed') !== undefined ? int(args, 'seed', 1) : seedList(1, int(args, 'base-seed', 1))[0]!;
  const every = Math.max(1, int(args, 'every', 4));
  const styles = cliStyles(args);
  const result = runMatch({ preset: p, difficulty: { home, away }, seed }, { replayEvery: every, ...(styles ? { styles } : {}) });
  const json = JSON.stringify(result.replay);
  const out = str(args, 'replay-out');
  if (out) {
    writeFileSync(out, json + '\n');
    console.error(
      `replay ${p.id} ${home} v ${away} seed ${seed}: ${result.score.home}-${result.score.away}, ` +
        `${result.replay!.frames.length} frames every ${every} steps -> ${out} (${(json.length / 1024).toFixed(0)} KiB)`,
    );
  } else {
    process.stdout.write(json + '\n');
  }
}

function batchMode(args: Args): void {
  const quick = args.has('quick');
  const levels = str(args, 'levels')?.split(',').map((s) => level(s.trim())) ?? [...DIFFICULTIES];
  const presets = str(args, 'presets')?.split(',').map((s) => preset(s.trim())) ?? [...PRESETS];
  const seeds = int(args, 'seeds', quick ? 2 : 6);
  // --seed is accepted as an alias of --base-seed.
  const baseSeed = int(args, 'base-seed', int(args, 'seed', 1));
  const out = str(args, 'out') ?? (quick ? undefined : 'docs/sim-report.md');

  const profilesPath = str(args, 'profiles');
  const profileTable = profilesPath ? (JSON.parse(readFileSync(profilesPath, 'utf8')) as BatchOptions['profileTable']) : undefined;
  for (const key of Object.keys(profileTable ?? {})) level(key);

  const total = levels.length * levels.length * presets.length * seeds;
  const tty = process.stderr.isTTY;
  const records = runBatch({
    levels,
    presets,
    seeds,
    baseSeed,
    ...(profileTable ? { profileTable } : {}),
    ...(cliStyles(args) ? { styles: cliStyles(args)! } : {}),
    onMatch: (done) => {
      if (tty && (done % 10 === 0 || done === total)) process.stderr.write(`\r${done}/${total} matches`);
    },
  });
  if (tty) process.stderr.write('\n');

  const meta = { levels, presetIds: presets.map((p) => p.id), seeds, baseSeed, source: gitSource(),
    note: [str(args, 'note'), profilesPath ? `Profile overrides from ${profilesPath}: \`${JSON.stringify(profileTable)}\`` : undefined]
      .filter(Boolean)
      .join('\n\n') || undefined,
  };
  console.log(renderConsole(records, meta));
  if (out) {
    // Keep a previously generated side-bias section (npm run sim -- --sidebias) intact.
    const prev = existsSync(out) ? readFileSync(out, 'utf8') : '';
    const i = prev.indexOf(SIDEBIAS_START);
    const j = prev.indexOf(SIDEBIAS_END);
    const kept = i >= 0 && j > i ? `\n${prev.slice(i, j + SIDEBIAS_END.length)}\n` : '';
    writeFileSync(out, renderMarkdown(records, meta) + '\n' + kept);
    console.log(`\nwrote ${out}`);
  }
}

const KNOWN = new Set([
  'help', 'quick', 'seeds', 'levels', 'presets', 'base-seed', 'seed', 'out', 'note', 'profiles',
  'replay', 'home', 'away', 'preset', 'every', 'replay-out', 'sidebias', 'strategy', 'tuning', 'gates', 'batch-seeds', 'mirror-seeds', 'baseline', 'save-baseline', 'strict', 'pair-seeds', 'style-swap', 'no-name-swap', 'audit-seeds', 'novice', 'skills', 'no-reference', 'style', 'home-style', 'away-style', 'style-compare',
]);

const SIDEBIAS_START = '<!-- sidebias:start -->';
const SIDEBIAS_END = '<!-- sidebias:end -->';

/** Replace (or append) the side-bias section of an existing report, leaving the rest intact. */
function spliceSection(path: string, section: string): void {
  const block = `${SIDEBIAS_START}\n${section}\n${SIDEBIAS_END}`;
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const i = current.indexOf(SIDEBIAS_START);
  const j = current.indexOf(SIDEBIAS_END);
  const next =
    i >= 0 && j > i
      ? current.slice(0, i) + block + current.slice(j + SIDEBIAS_END.length)
      : `${current.trimEnd()}${current ? '\n\n' : ''}${block}\n`;
  writeFileSync(path, next.endsWith('\n') ? next : next + '\n');
}

/** Replace (or append) a marked section in a markdown file, leaving the rest intact. */
function spliceMarked(path: string, name: string, section: string): void {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const block = `${start}\n${section}\n${end}`;
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const i = current.indexOf(start);
  const j = current.indexOf(end);
  const next =
    i >= 0 && j > i
      ? current.slice(0, i) + block + current.slice(j + end.length)
      : `${current.trimEnd()}${current ? '\n\n' : ''}${block}\n`;
  writeFileSync(path, next.endsWith('\n') ? next : `${next}\n`);
}

/** Release gates; exit code 1 when a core gate (or, with --strict, a phase 1 target) fails. */
function gatesMode(args: Args): void {
  const quick = args.has('quick');
  const baselinePath = str(args, 'baseline') ?? 'docs/gates-baseline.json';
  const save = args.get('save-baseline');
  const baseline: Tracking | null = !save && existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, 'utf8')) as { tracking: Tracking }).tracking : null;
  const tty = process.stderr.isTTY;
  const t0 = performance.now();
  const report = runGates(
    {
      batchSeeds: int(args, 'batch-seeds', quick ? 2 : 6),
      // --seeds N is an alias of --mirror-seeds (seeds per preset per level); 300 gives 600 matches per level.
      mirrorSeeds: int(args, 'mirror-seeds', int(args, 'seeds', quick ? 4 : DEFAULT_MIRROR_SEEDS)),
      auditSeeds: int(args, 'audit-seeds', quick ? 1 : 2),
      baseSeed: int(args, 'base-seed', 1),
      onProgress: (label, done, total) => {
        if (tty && (done % 20 === 0 || done === total)) process.stderr.write(`\r${label} ${done}/${total}   `);
      },
    },
    baseline,
  );
  if (tty) process.stderr.write('\n');
  const source = gitSource();
  const md = renderGates(report, source);
  console.log(md);
  console.log(`(${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  if (save) {
    const path = typeof save === 'string' ? save : baselinePath;
    writeFileSync(path, `${JSON.stringify({ source, savedAt: new Date().toISOString(), tracking: report.tracking }, null, 2)}\n`);
    console.log(`saved baseline to ${path}`);
  }
  const out = str(args, 'out') ?? (quick ? undefined : 'docs/sim-report.md');
  if (out) {
    spliceMarked(out, 'gates', md);
    console.log(`wrote gates section to ${out}`);
  }
  const failed = report.gates.filter((g) => g.pass === false && (g.tier === 'core' || args.has('strict')));
  if (failed.length > 0) {
    console.error(`gates failed: ${failed.map((g) => g.name).join('; ')}`);
    process.exit(1);
  }
}

const DATA_START = '<!-- strategy-data:start -->';
const DATA_END = '<!-- strategy-data:end -->';

/** Strategy analysis: instrumented mirror matches; splices generated tables into the doc. */
function strategyMode(args: Args): void {
  const levels = str(args, 'levels')?.split(',').map((s) => level(s.trim())) ?? [...DIFFICULTIES];
  const presets = str(args, 'presets')?.split(',').map((s) => preset(s.trim())) ?? [...PRESETS];
  const seeds = int(args, 'seeds', args.has('quick') ? 4 : 60);
  const baseSeed = int(args, 'base-seed', int(args, 'seed', 1));
  const tuning = str(args, 'tuning');
  // Analysis-only what-if: patch simulation TUNING in memory for this process (never written).
  if (tuning) Object.assign(TUNING as Record<string, unknown>, JSON.parse(tuning));
  const out = str(args, 'out') ?? (args.has('quick') || tuning ? undefined : 'docs/strategy-data.md');
  const tty = process.stderr.isTTY;
  const t0 = performance.now();
  const data = runStrategy({
    levels,
    presets,
    seeds,
    baseSeed,
    onMatch: (done, total) => {
      if (tty && (done % 20 === 0 || done === total)) process.stderr.write(`\r${done}/${total} matches`);
    },
  });
  if (tty) process.stderr.write('\n');
  const source = [gitSource(), tuning ? `TUNING override ${tuning}` : undefined].filter(Boolean).join('; ');
  const md = renderStrategyData(data, { levels, presetIds: presets.map((p) => p.id), seeds, source });
  console.log(`${data.length} instrumented matches in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  if (!out) {
    console.log(md);
    return;
  }
  const block = `${DATA_START}\n${md}\n${DATA_END}`;
  const current = existsSync(out) ? readFileSync(out, 'utf8') : '';
  const i = current.indexOf(DATA_START);
  const j = current.indexOf(DATA_END);
  const next =
    i >= 0 && j > i
      ? current.slice(0, i) + block + current.slice(j + DATA_END.length)
      : `${current ? `${current.trimEnd()}\n\n` : '# Strategy data\n\n## Data\n\n'}${block}\n`;
  writeFileSync(out, next);
  console.log(`wrote data tables to ${out}`);
}

function sideBiasMode(args: Args): void {
  const quick = args.has('quick');
  const levels = str(args, 'levels')?.split(',').map((s) => level(s.trim()));
  const presets = str(args, 'presets')?.split(',').map((s) => preset(s.trim()));
  const seeds = int(args, 'seeds', quick ? 6 : 60);
  const pairSeeds = int(args, 'pair-seeds', Math.ceil(seeds / 2));
  const baseSeed = int(args, 'base-seed', int(args, 'seed', 1));
  const out = str(args, 'out') ?? (quick ? undefined : 'docs/sim-report.md');
  const tty = process.stderr.isTTY;
  const data = runSideBias({
    ...(levels ? { levels } : {}),
    ...(presets ? { presets } : {}),
    seeds,
    pairSeeds,
    baseSeed,
    styleSwap: args.has('style-swap'),
    nameSwap: !args.has('no-name-swap'),
    auditSeeds: int(args, 'audit-seeds', quick ? 1 : 3),
    onMatch: (done, total) => {
      if (tty && (done % 20 === 0 || done === total)) process.stderr.write(`\r${done}/${total} matches`);
    },
  });
  if (tty) process.stderr.write('\n');
  const s = summarizeSides(data.mirror);
  console.log(`side bias: ${data.mirror.length} mirror + ${data.swapped.length} swapped-level matches`);
  console.log(`mirror H-D-A ${s.homeWins}-${s.draws}-${s.awayWins}, goals ${s.goals.home.toFixed(2)}-${s.goals.away.toFixed(2)}`);
  for (const line of verdict(data).lines) console.log(`  ${line}`);
  if (data.audit) {
    const a = data.audit;
    console.log(
      `  mirror audit: ${a.mismatches} mismatched ticks over ${a.matches} matches (pickup ties ${a.byKind['pickup tie']}, action races ${a.byKind['action race']}, other ${a.byKind.other}); resolved for home ${a.favored.home}, away ${a.favored.away}`,
    );
  }
  if (out) {
    const source = gitSource();
    spliceSection(out, renderSideBias(data, [str(args, 'note'), source ? `Source: ${source}.` : undefined].filter(Boolean).join(' ')));
    console.log(`\nwrote side-bias section to ${out}`);
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  for (const key of args.keys()) if (!KNOWN.has(key)) throw new Error(`unknown flag --${key} (see --help)`);
  if (args.has('help')) {
    console.log(
      [
        'npm run sim -- [--seeds N] [--levels a,b] [--presets id,id] [--base-seed N] [--out path] [--quick] [--note text] [--profiles overrides.json]',
        'npm run sim -- --sidebias [--seeds N per level x preset variant] [--pair-seeds N] [--audit-seeds N] [--style-swap] [--levels a,b] [--out path] [--quick]',
        'npm run sim -- --gates [--batch-seeds N] [--mirror-seeds|--seeds N per preset per level (default 40; 300 = 600 matches per level)] [--audit-seeds N] [--baseline path] [--save-baseline [path]] [--strict] [--out path] [--quick]',
        'npm run sim -- --strategy [--seeds N] [--levels a,b] [--out docs/strategy-data.md] [--quick] [--tuning \'{"carrierSpeed":3}\']',
        'npm run sim -- --style-compare [--levels pro,allstar,legend] [--seeds N per preset] [--out path]   (dev/internal AI styles)',
        'npm run sim -- [batch or --replay] --style attacking | --home-style S --away-style S   (dev/internal)',
        'npm run sim -- --novice [--seeds N per level x skill x preset] [--levels a,b] [--skills novice,regular,idle,ai] [--no-reference] [--profiles away-overrides.json] [--out path (default docs/novice-baseline.md only for a run with no other flags)] [--quick]',
        'npm run sim -- --replay [--home L] [--away L] [--preset id] [--seed N] [--every N] [--replay-out path]',
      ].join('\n'),
    );
  } else if (args.has('gates')) {
    gatesMode(args);
  } else if (args.has('strategy')) {
    strategyMode(args);
  } else if (args.has('sidebias')) {
    sideBiasMode(args);
  } else if (args.has('style-compare')) {
    styleCompareMode(args);
  } else if (args.has('novice')) {
    noviceMode(args);
  } else if (args.has('replay')) {
    replayMode(args);
  } else {
    batchMode(args);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
