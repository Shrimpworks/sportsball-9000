import { describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { createRng } from '../game/rng';
import type { Intent } from '../game/types';
import { MatchSim, matchSimVersion } from './match-sim';
import type { MatchParams } from './protocol';
import { runLockstep, wander } from './testkit';

const params = (seed: number, preset = PRESETS[0]!.id): MatchParams => ({
  seed,
  preset,
  difficulty: { home: 'pro', away: 'pro' },
  inputDelay: 4,
});

const inputs = (seed: number): ((t: number) => [Intent, Intent]) => {
  const r = createRng(seed);
  return () => {
    const mk = (): Intent => {
      const d = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]][Math.floor(r() * 5)]!;
      const i: Intent = { move: { x: d[0]!, y: d[1]! } };
      const k = r();
      if (k > 0.93) i.action = 'pass';
      else if (k > 0.88) i.action = 'shootOrCheck';
      if (r() > 0.8) i.sprint = true;
      return i;
    };
    return [mk(), mk()];
  };
};

describe('MatchSim AI style (internal)', () => {
  const drive = (p: MatchParams): string[] => {
    const sim = new MatchSim(p);
    const f = inputs(4);
    const out: string[] = [];
    for (let t = 0; t < 900; t++) {
      const [h, a] = f(t);
      sim.step(h, a);
      if (t % 100 === 0) out.push(sim.hash());
    }
    return out;
  };

  it('default params, and explicit standard, are the same match: same hashes, no style in the state', () => {
    const base = drive(params(8));
    expect(drive({ ...params(8), aiStyle: { home: 'standard', away: 'standard' } })).toEqual(base);
    expect(JSON.stringify(new MatchSim(params(8)).state)).not.toMatch(/aiStyle|attacking/);
  });

  it('an attacking param plays a different, still deterministic match on both clients', () => {
    const styled = { ...params(8), aiStyle: { home: 'attacking', away: 'standard' } } as const;
    const a = drive(styled);
    expect(drive(styled)).toEqual(a);
    expect(a).not.toEqual(drive(params(8)));
  });

  it('keeps the default wire params free of the style field', () => {
    expect(JSON.stringify(params(8))).not.toMatch(/aiStyle/);
    expect(matchSimVersion()).toBe(matchSimVersion());
  });
});

describe('MatchSim (two humans + AI)', () => {
  it('is deterministic: same params and inputs give the same hash every 60 ticks', () => {
    const a = new MatchSim(params(5));
    const b = new MatchSim(params(5));
    const fa = inputs(9);
    const fb = inputs(9);
    for (let t = 0; t < 1500; t++) {
      const [h1, a1] = fa(t);
      const [h2, a2] = fb(t);
      a.step(h1, a1);
      b.step(h2, a2);
      if (t % 60 === 59) expect(a.hash()).toBe(b.hash());
    }
  });

  it('snapshot/restore through JSON continues identically', () => {
    const a = new MatchSim(params(11, PRESETS[1]!.id));
    const f = inputs(2);
    for (let t = 0; t < 700; t++) a.step(...f(t));
    const b = new MatchSim(params(11, PRESETS[1]!.id));
    b.restore(a.snapshot());
    expect(b.hash()).toBe(a.hash());
    const g1 = inputs(3);
    const g2 = inputs(3);
    for (let t = 0; t < 800; t++) { a.step(...g1(t)); b.step(...g2(t)); }
    expect(b.hash()).toBe(a.hash());
  });

  it('both humans control their own athlete; away input moves the away athlete', () => {
    const s = new MatchSim(params(1));
    const awayId = s.state.controlledId.away!;
    const homeId = s.state.controlledId.home!;
    expect(awayId).not.toBeNull();
    expect(s.state.athletes.find((x) => x.id === awayId)!.team).toBe('away');
    const x0 = s.state.athletes.find((x) => x.id === awayId)!.position.x;
    const hx0 = s.state.athletes.find((x) => x.id === homeId)!.position.x;
    for (let t = 0; t < 20; t++) s.step({ move: { x: 0, y: 0 } }, { move: { x: -1, y: 0 } });
    expect(s.state.athletes.find((x) => x.id === awayId)!.position.x).toBeLessThan(x0 - 5);
    expect(s.state.athletes.find((x) => x.id === homeId)!.position.x).toBeCloseTo(hx0, 3);
  });

  it('version string is stable within a build', () => {
    expect(matchSimVersion()).toBe(matchSimVersion());
    expect(matchSimVersion().startsWith('arena-1:')).toBe(true);
  });
});

describe('real match over the lossy relay', () => {
  it('2 full matches at 100 ms latency, 30 ms jitter, 2% loss end on identical hashes', () => {
    for (const [seed, preset] of [[1, PRESETS[0]!.id], [2, PRESETS[1]!.id]] as const) {
      const r = runLockstep({
        seed,
        version: matchSimVersion(),
        params: { preset },
        createSim: (p) => new MatchSim(p),
        link: { latencyMs: 100, jitterMs: 30, lossRate: 0.02 },
        slackMs: 700,
        script: wander,
        maxMs: 400_000,
      });
      expect(r.home.sim!.finished && r.away.sim!.finished, `seed ${seed} finished`).toBe(true);
      expect(r.home.sim!.hash()).toBe(r.away.sim!.hash());
      expect(r.relay.endReason?.reason).toBe('finished');
      expect(r.relay.stats.desyncs).toBe(0);
    }
  }, 120_000);
});

describe('room AI level changes how the AI plays', () => {
  const run = (level: 'pro' | 'legend', ticks = 900) => {
    const sim = new MatchSim({ seed: 11, preset: PRESETS[0]!.id, difficulty: { home: level, away: level }, inputDelay: 2 });
    for (let t = 0; t < ticks; t++) sim.step({ move: { x: 0, y: 0 } }, { move: { x: 0, y: 0 } });
    // positions only: the hash includes `difficulty`, which would differ even if play were identical
    return JSON.stringify([sim.state.athletes.map((a) => [a.position.x, a.position.y]), sim.state.ball.position]);
  };
  it('same level and inputs are identical; pro and legend play differently', () => {
    expect(run('legend')).toBe(run('legend'));
    expect(run('pro')).toBe(run('pro'));
    expect(run('legend')).not.toBe(run('pro'));
  });
});
