import { describe, expect, it } from 'vitest';
import { PRESETS, SPAWNS } from './config';
import { fixtureMatch } from './fixture';
import { mirrorId, mirrorIntent, mirrorMatch, mirrorPoint } from './symmetry';

describe('symmetry helpers', () => {
  it('kickoff spawns are exact mirrors with paired IDs', () => {
    for (const slot of SPAWNS.home) {
      const twin = SPAWNS.away.find((s) => s.id === mirrorId(slot.id))!;
      expect(twin.role).toBe(slot.role);
      expect(twin.position).toEqual(mirrorPoint(slot.position));
    }
  });

  it('the kickoff fixture is its own mirror apart from the controlled athlete', () => {
    const s = fixtureMatch(PRESETS[0]!);
    const m = mirrorMatch(s);
    expect(m.athletes.map((a) => [a.id, a.team, a.role, a.position, a.facing])).toEqual(
      s.athletes.map((a) => [a.id, a.team, a.role, a.position, a.facing]),
    );
    expect(m.ball.position).toEqual(s.ball.position);
  });

  it('mirroring twice is the identity', () => {
    const s = fixtureMatch(PRESETS[1]!, { difficulty: { home: 'rookie', away: 'legend' }, seed: 9 });
    s.athletes[2]!.position = { x: 123, y: 45 };
    s.athletes[2]!.velocity = { x: 1.5, y: -2 };
    s.ball.carrierId = 3;
    s.score = { home: 2, away: 1 };
    s.stats.home.shots = 4;
    expect(mirrorMatch(mirrorMatch(s))).toEqual(s);
  });

  it('mirrors intents and does not mutate the input', () => {
    const i = { move: { x: 0.6, y: 0.8 }, action: 'pass' as const, sprint: true };
    expect(mirrorIntent(i)).toEqual({ move: { x: -0.6, y: 0.8 }, action: 'pass', sprint: true });
    const s = fixtureMatch(PRESETS[0]!);
    const before = JSON.stringify(s);
    mirrorMatch(s);
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe('strategy phase 1 contract', () => {
  it('mirrors first-touch grace with the athlete', () => {
    const s = fixtureMatch(PRESETS[0]!);
    s.athletes[1]!.graceTicks = 12; // home id 2
    const m = mirrorMatch(s);
    expect(m.athletes.find((a) => a.id === 7)!.graceTicks).toBe(12);
    expect(m.athletes.find((a) => a.id === 2)!.graceTicks).toBe(0);
  });
});
