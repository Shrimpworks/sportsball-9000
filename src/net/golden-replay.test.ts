import { describe, expect, it } from 'vitest';
import fixtureJson from './golden/replay-1.json';
import { b64decode, b64encode, firstDiff, firstMismatch, replay, type GoldenFixture } from './golden-replay';

const fixture = fixtureJson as unknown as GoldenFixture;

describe('recorded two-human golden replay', () => {
  it('replays deterministically and checkpoints every 60 ticks plus start and end', () => {
    const a = replay(fixture);
    expect(replay(fixture)).toEqual(a);
    expect(a.checkpoints[0]![0]).toBe(0);
    expect(a.checkpoints[1]![0]).toBe(60);
    expect(a.checkpoints.at(-1)![0]).toBeGreaterThanOrEqual(5400);
    expect(a.checkpoints.length).toBeGreaterThan(90);
  });

  it('the log carries real input from both humans', () => {
    const bytes = b64decode(fixture.inputs);
    expect(bytes.length).toBe(fixture.ticks * 2);
    const moving = (offset: number) => bytes.filter((_, i) => i % 2 === offset).filter((c) => (c & 0x0f) !== 0).length;
    expect(moving(0)).toBeGreaterThan(fixture.ticks * 0.5);
    expect(moving(1)).toBeGreaterThan(fixture.ticks * 0.5);
  });

  it('a changed input byte is caught at the next checkpoint at or after it', () => {
    const bytes = b64decode(fixture.inputs);
    const tick = 1234;
    bytes[tick * 2] = bytes[tick * 2] === 3 ? 7 : 3;
    const mm = firstMismatch(replay(fixture).checkpoints, replay({ ...fixture, inputs: b64encode(bytes) }).checkpoints);
    expect(mm).not.toBeNull();
    expect(mm!.tick).toBeGreaterThanOrEqual(tick);
    expect(mm!.tick).toBeLessThanOrEqual(tick + 60);
  });

  it('stopAt returns the state at that tick and firstDiff names the changed field', () => {
    const a = JSON.parse(replay(fixture, 60, 600).stateJson!) as { tick: number; ball: { position: { x: number } } };
    expect(a.tick).toBe(600);
    const b = structuredClone(a);
    b.ball.position.x += 1e-9;
    expect(firstDiff(a, b)).toEqual({ path: '$.ball.position.x', a: a.ball.position.x, b: b.ball.position.x });
    expect(firstDiff(a, structuredClone(a))).toBeNull();
    expect(firstDiff({ l: [1, 2, 3] }, { l: [1, 2, 4] })).toEqual({ path: '$.l[2]', a: 3, b: 4 });
  });

  it('base64 round-trips', () => {
    const bytes = [0, 1, 2, 3, 250, 255, 7];
    expect(b64decode(b64encode(bytes))).toEqual(bytes);
  });
});
