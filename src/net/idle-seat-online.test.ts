// Two online clients over the real rollback relay, real MatchSim: the away player goes AFK (the
// client freezes, the relay neutral-fills its input) while home keeps carrying the ball into the
// idle athlete. Both clients must agree with the oracle, the idle seat must never switch or run
// by itself, and its athlete must make collision tackles (TUNING.tackle*).
import { describe, expect, it } from 'vitest';
import { PRESETS } from '../game/config';
import { TUNING } from '../game/match';
import type { Intent, MatchState } from '../game/types';
import { MatchSim } from './match-sim';
import { decodeIntent, encodeIntent, type MatchParams } from './protocol';
import { runRollback } from './testkit-rb';

const DELAY = 2;
const NEUTRAL: Intent = { move: { x: 0, y: 0 } };

/** Home's input from the state: carry straight at away's controlled athlete, else chase the ball. */
function homeIntent(s: MatchState): Intent {
  const me = s.athletes.find((a) => a.id === s.controlledId.home)!;
  const target =
    s.ball.carrierId === me.id ? s.athletes.find((a) => a.id === s.controlledId.away)!.position : s.ball.position;
  const dx = target.x - me.position.x;
  const dy = target.y - me.position.y;
  const l = Math.sqrt(dx * dx + dy * dy) || 1;
  return { move: { x: dx / l, y: dy / l }, sprint: true };
}

type Tally = { tackles: number; autoHops: number };

/** Steps a sim through `log` and tallies the idle away seat's tackles and auto-switch hops. */
function tally(params: MatchParams, log: readonly (readonly [number, number, ...unknown[]])[]): Tally {
  const sim = new MatchSim(params);
  const out: Tally = { tackles: 0, autoHops: 0 };
  for (const [h, a] of log) {
    if (sim.finished) break;
    const s = sim.state;
    const ctl = s.controlledId.away;
    const idle = s.idleTicks.away >= TUNING.idleSeatTicks - 1;
    const playing = s.phase === 'playing';
    const keeper = s.athletes.find((x) => x.id === ctl)?.role === 'keeper';
    const before = s.events.length;
    sim.step(decodeIntent(h), decodeIntent(a));
    const after = sim.state;
    for (const e of after.events.slice(before)) if (e.type === 'check' && e.team === 'away' && e.athleteId === ctl && idle) out.tackles++;
    if (idle && playing && after.phase === 'playing' && after.controlledId.away !== ctl && after.ball.carrierId !== after.controlledId.away && !keeper) out.autoHops++;
  }
  return out;
}

describe('online: an AFK seat does not play, but tackles a carrier that runs into it', () => {
  it('two clients over the relay, away frozen (neutral-filled): oracle equality, tackles, no auto-switch', { timeout: 120_000 }, () => {
    const params: MatchParams = { seed: 11, preset: PRESETS[0]!.id, difficulty: { home: 'pro', away: 'pro' }, inputDelay: DELAY };
    // Record home's trace offline against a neutral away seat (the first DELAY ticks are neutral online).
    const pre = new MatchSim(params);
    const trace: number[] = [];
    while (!pre.finished) {
      const code = pre.tick < DELAY ? 0 : encodeIntent(homeIntent(pre.state));
      trace.push(code);
      pre.step(decodeIntent(code), NEUTRAL);
    }
    let calls = 0;
    const r = runRollback({
      params,
      inputDelay: DELAY,
      createSim: (p) => new MatchSim(p),
      script: (_ms, side) => (side === 'home' ? decodeIntent(trace[calls++ + DELAY] ?? 0) : NEUTRAL),
      link: { latencyMs: 20 },
      afk: { side: 'away', fromMs: 1500, toMs: 100_000 }, // frozen past full time, then catches up
      maxMs: 200_000,
    });
    expect(r.home.sim!.finished && r.away.sim!.finished).toBe(true);
    const truth = r.oracleHash();
    expect(r.home.sim!.hash()).toBe(truth);
    expect(r.away.sim!.hash()).toBe(truth);
    expect(r.relay.stats.filled.away).toBeGreaterThan(4000); // away's input came from the relay's neutral fill

    const t = tally(params, r.relay.authoritativeLog());
    expect(t.tackles).toBeGreaterThan(0);
    expect(t.autoHops).toBe(0);
  });
});
