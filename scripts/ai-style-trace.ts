// Visual proof for the attacking AI style (dev/internal). See docs/ai-styles.md.
//
//   npx tsx scripts/ai-style-trace.ts --out <dir> [--level pro] [--seeds 40]
//
// Plays attacking (home, attacks right) vs standard (away) matches and picks three possessions:
//   1. a flank build-up (several passes, most forward progress on the wings),
//   2. a drop-back reset (a backward pass followed by a long forward carry),
//   3. a swarm (three or more attackers in the box with a shot),
// and writes one SVG per possession plus an index.md explaining them. Trails are the athletes'
// paths (home blue, away red), the yellow line is the ball, numbered dots mark each pass release.

import { buildCpuIntents } from '../src/game/ai';
import { attackPhase, depthOf, findHole } from '../src/game/ai-style';
import { PRESETS } from '../src/game/config';
import { createMatch, stepMatch } from '../src/game/match';
import type { Difficulty, Intent, MatchState, Vec } from '../src/game/types';

type NodeProcess = {
  argv: string[];
  getBuiltinModule(id: 'node:fs'): { writeFileSync(path: string, data: string): void; mkdirSync(path: string, o: { recursive: boolean }): void };
};
const proc = (globalThis as unknown as { process: NodeProcess }).process;
const { writeFileSync, mkdirSync } = proc.getBuiltinModule('node:fs');
const args = new Map<string, string>();
for (let i = 2; i < proc.argv.length; i += 2) args.set(proc.argv[i]!.replace(/^--/, ''), proc.argv[i + 1] ?? '');
const outDir = args.get('out');
if (!outDir) throw new Error('usage: --out <dir> [--level pro] [--seeds 40]');
const level = (args.get('level') ?? 'pro') as Difficulty;
const seedCount = Number(args.get('seeds') ?? 40);
const IDLE: Intent = { move: { x: 0, y: 0 } };

type Frame = {
  tick: number;
  athletes: { id: number; team: 'home' | 'away'; x: number; y: number }[];
  ball: Vec;
  carrier: number | null;
  phase: string;
  inBox: number;
};
type Release = { tick: number; from: number; to: number | null; kind: 'pass' | 'shot'; back: boolean };

function playMatch(seed: number): { frames: Frame[]; releases: Release[] } {
  const s: MatchState = createMatch(PRESETS[seed % 2]!, { difficulty: { home: level, away: level }, seed });
  const frames: Frame[] = [];
  const releases: Release[] = [];
  let lastPasses = 0;
  let lastShots = 0;
  let tick = 0;
  while (s.phase !== 'finished' && tick < 6000) {
    const prev = s.athletes.find((a) => a.id === s.ball.carrierId);
    const cpu = buildCpuIntents(s, { controlHome: true, styles: { home: 'attacking' } });
    const phase = attackPhase(s, 'home', findHole(s, 'home'));
    stepMatch(s, cpu.get(s.controlledId.home ?? -1) ?? IDLE, cpu);
    tick += 1;
    if (s.phase !== 'playing') continue;
    if (s.stats.home.passes > lastPasses && prev && prev.team === 'home') {
      const to = s.athletes.find((a) => a.id === s.ball.intendedReceiverId);
      releases.push({ tick, from: prev.id, to: to?.id ?? null, kind: 'pass', back: !!to && depthOf('home', to.position.x) < depthOf('home', prev.position.x) - 30 });
    }
    if (s.stats.home.shots > lastShots && prev && prev.team === 'home') releases.push({ tick, from: prev.id, to: null, kind: 'shot', back: false });
    lastPasses = s.stats.home.passes;
    lastShots = s.stats.home.shots;
    if (tick % 3 === 0) {
      frames.push({
        tick,
        athletes: s.athletes.map((a) => ({ id: a.id, team: a.team, x: a.position.x, y: a.position.y })),
        ball: { ...s.ball.position },
        carrier: s.ball.carrierId,
        phase,
        inBox: s.athletes.filter((a) => a.team === 'home' && a.role === 'field' && a.position.x >= 760 && Math.abs(a.position.y - 270) <= 170).length,
      });
    }
  }
  return { frames, releases };
}

type Episode = { name: string; title: string; why: string; seed: number; from: number; to: number; frames: Frame[]; releases: Release[] };

/** Path length of the ball over frames, and how directly it goes (displacement / path length). */
const directness = (frames: readonly Frame[]): number => {
  let len = 0;
  for (let i = 1; i < frames.length; i += 1) len += Math.hypot(frames[i]!.ball.x - frames[i - 1]!.ball.x, frames[i]!.ball.y - frames[i - 1]!.ball.y);
  const first = frames[0]!.ball;
  const last = frames[frames.length - 1]!.ball;
  return len === 0 ? 0 : Math.hypot(last.x - first.x, last.y - first.y) / len;
};
const onlyHomeCarry = (frames: readonly Frame[]): boolean => frames.every((f) => f.carrier === null || f.carrier <= 5);

function findEpisodes(): Episode[] {
  const found: Partial<Record<'flank' | 'reset' | 'swarm', { score: number; ep: Episode }>> = {};
  for (let seed = 1; seed <= seedCount; seed += 1) {
    const { frames, releases } = playMatch(seed);
    const win = (a: number, b: number) => ({ frames: frames.filter((f) => f.tick >= a && f.tick <= b), releases: releases.filter((r) => r.tick >= a && r.tick <= b) });
    for (const f of frames) {
      if (f.tick % 60 !== 0) continue;
      // 1. Flank build-up: a 5 s window, clean path, mostly on a wing, 3-8 passes, steady progress.
      {
        const a = f.tick;
        const b = f.tick + 300;
        const { frames: wf, releases: wr } = win(a, b);
        if (wf.length >= 50 && onlyHomeCarry(wf)) {
          const passes = wr.filter((r) => r.kind === 'pass');
          const wingShare = wf.filter((x) => Math.abs(x.ball.y - 270) > 90).length / wf.length;
          const gain = wf[wf.length - 1]!.ball.x - wf[0]!.ball.x;
          const sc = wingShare * 10 + gain / 100 + directness(wf) * 6 + Math.min(passes.length, 6);
          const keeperRelease = wr.some((r) => r.from === 1);
          if (!keeperRelease && passes.length >= 3 && passes.length <= 8 && wingShare >= 0.6 && gain >= 280 && wf[0]!.ball.x >= 150 && wf[0]!.ball.x < 500 && (!found.flank || sc > found.flank.score)) {
            found.flank = { score: sc, ep: { name: 'flank-buildup', title: 'Flank build-up: short passes up the touchline', why: `${passes.length} passes in ${(wf.length * 3) / 60} s with ${(wingShare * 100).toFixed(0)}% of the ball's time in the wing thirds; the ball goes from x=${wf[0]!.ball.x.toFixed(0)} to x=${wf[wf.length - 1]!.ball.x.toFixed(0)}.`, seed, from: a, to: b, frames: wf, releases: wr } };
          }
        }
      }
      // 2. Drop-back reset: a backward pass in the own half, then the ball is carried and passed far upfield.
      {
        const a = f.tick;
        const b = f.tick + 360;
        const { frames: wf, releases: wr } = win(a, b);
        const back = wr.find((r) => r.kind === 'pass' && r.back);
        if (wf.length >= 50 && back && onlyHomeCarry(wf)) {
          const before = wf.filter((x) => x.tick <= back.tick);
          const after = wf.filter((x) => x.tick >= back.tick);
          const drop = (before[0]?.ball.x ?? 0) - (after[0]?.ball.x ?? 0);
          const gain = Math.max(...after.map((x) => x.ball.x)) - (after[0]?.ball.x ?? 0);
          const sc = gain + drop * 2 + directness(after) * 100;
          if (drop >= 20 && gain >= 300 && (after[0]?.ball.x ?? 999) < 520 && (!found.reset || sc > found.reset.score)) {
            found.reset = { score: sc, ep: { name: 'drop-back-reset', title: 'Drop-back reset: back-pass, then break forward again', why: `A backward pass at tick ${back.tick} to the safe outlet (the ball drops ${drop.toFixed(0)} units), then the ball gains ${gain.toFixed(0)} units upfield.`, seed, from: a, to: b, frames: wf, releases: wr } };
          }
        }
      }
    }
    // 3. Swarm: the 4 s leading up to a shot with 3+ attackers in the box.
    for (const r of releases) {
      if (r.kind !== 'shot' || r.from > 5) continue;
      const a = Math.max(0, r.tick - 240);
      const b = r.tick + 30;
      const { frames: wf, releases: wr } = win(a, b);
      if (wf.length < 40) continue;
      const maxBox = Math.max(...wf.map((x) => x.inBox));
      const sc = maxBox * 10 + directness(wf) * 5 + wr.filter((x) => x.kind === 'pass').length;
      if (maxBox >= 3 && onlyHomeCarry(wf) && (!found.swarm || sc > found.swarm.score)) {
        found.swarm = { score: sc, ep: { name: 'swarm', title: 'Swarm: runners flood the box, then the shot', why: `${maxBox} attackers inside the box at once, ${wr.filter((x) => x.kind === 'pass').length} pass(es) and a shot in ${(wf.length * 3) / 60} s.`, seed, from: a, to: b, frames: wf, releases: wr } };
      }
    }
  }
  return [found.flank?.ep, found.reset?.ep, found.swarm?.ep].filter((e): e is Episode => !!e);
}

const SCALE = 1.1;
const X = (x: number): number => 20 + x * SCALE;
const Y = (y: number): number => 50 + y * SCALE;

function svg(ep: Episode): string {
  const w = 960 * SCALE + 40;
  const h = 540 * SCALE + 110;
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="system-ui, sans-serif">`);
  out.push(`<rect width="${w}" height="${h}" fill="#0f1b2d"/>`);
  out.push(`<text x="20" y="26" fill="#fff" font-size="18" font-weight="600">${ep.title}</text>`);
  out.push(`<text x="20" y="44" fill="#9db4d0" font-size="12">seed ${ep.seed}, ticks ${ep.from}-${ep.to} (home = attacking style, attacks right)  ${ep.why}</text>`);
  out.push(`<rect x="${X(0)}" y="${Y(0)}" width="${960 * SCALE}" height="${540 * SCALE}" fill="#1c3a2b" stroke="#cfe3d6" stroke-width="2"/>`);
  out.push(`<line x1="${X(480)}" y1="${Y(0)}" x2="${X(480)}" y2="${Y(540)}" stroke="#cfe3d6" stroke-opacity="0.35"/>`);
  out.push(`<rect x="${X(760)}" y="${Y(100)}" width="${200 * SCALE}" height="${340 * SCALE}" fill="none" stroke="#cfe3d6" stroke-opacity="0.35" stroke-dasharray="4 4"/>`);
  out.push(`<rect x="${X(960)}" y="${Y(204)}" width="8" height="${132 * SCALE}" fill="#fff"/><rect x="${X(0) - 8}" y="${Y(204)}" width="8" height="${132 * SCALE}" fill="#fff"/>`);
  const first = ep.frames[0];
  if (first) {
    for (const a of first.athletes) {
      const pts = ep.frames.map((f) => f.athletes.find((x) => x.id === a.id)!).map((p) => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join(' ');
      out.push(`<polyline points="${pts}" fill="none" stroke="${a.team === 'home' ? '#4ea1ff' : '#ff6b6b'}" stroke-opacity="${a.team === 'home' ? 0.6 : 0.22}" stroke-width="1.6"/>`);
    }
    const last = ep.frames[ep.frames.length - 1]!;
    for (const a of last.athletes) {
      out.push(`<circle cx="${X(a.x)}" cy="${Y(a.y)}" r="11" fill="${a.team === 'home' ? '#2f80ed' : '#eb5757'}" stroke="#fff" stroke-width="1.5"/>`);
      out.push(`<text x="${X(a.x)}" y="${Y(a.y) + 4}" fill="#fff" font-size="11" text-anchor="middle" font-weight="700">${a.id}</text>`);
    }
    const ball = ep.frames.map((f) => `${X(f.ball.x).toFixed(1)},${Y(f.ball.y).toFixed(1)}`).join(' ');
    out.push(`<polyline points="${ball}" fill="none" stroke="#ffd84d" stroke-width="3" stroke-opacity="0.9"/>`);
    ep.releases.forEach((r, i) => {
      const f = ep.frames.find((x) => x.tick >= r.tick) ?? last;
      const col = r.kind === 'shot' ? '#ff9f1a' : r.back ? '#c58bff' : '#ffd84d';
      out.push(`<circle cx="${X(f.ball.x)}" cy="${Y(f.ball.y)}" r="9" fill="${col}" stroke="#000" stroke-width="1"/>`);
      out.push(`<text x="${X(f.ball.x)}" y="${Y(f.ball.y) + 4}" fill="#000" font-size="10" text-anchor="middle" font-weight="700">${r.kind === 'shot' ? 'S' : i + 1}</text>`);
    });
  }
  out.push(`<text x="20" y="${Y(540) + 24}" fill="#9db4d0" font-size="12">Numbered dots = pass releases in order (yellow forward, purple backward / recycle), S = shot. Trails = paths of every athlete over the window; filled circles = final positions.</text>`);
  out.push('</svg>');
  return out.join('\n');
}

const episodes = findEpisodes();
mkdirSync(outDir, { recursive: true });
const index: string[] = [`# Attacking style traces (${level}, attacking home vs standard away)`, ''];
for (const ep of episodes) {
  writeFileSync(`${outDir}/${ep.name}.svg`, svg(ep));
  index.push(`## ${ep.title}`, '', `![${ep.name}](${ep.name}.svg)`, '', `${ep.why} Seed ${ep.seed}, ticks ${ep.from}-${ep.to}.`, '');
}
if (episodes.length < 3) index.push(`Only ${episodes.length} of 3 episode types were found in ${seedCount} seeds; raise --seeds.`);
writeFileSync(`${outDir}/index.md`, index.join('\n') + '\n');
console.log(`wrote ${episodes.length} traces to ${outDir}: ${episodes.map((e) => e.name).join(', ')}`);
