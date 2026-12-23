import { describe, expect, it } from 'vitest';
import { ConnectionGuard } from './guard';

const mk = (over: Partial<ConstructorParameters<typeof ConnectionGuard>[0]> = {}) => {
  const clock = { t: 0 };
  const g = new ConnectionGuard({ maxMessageBytes: 4096, maxSnapshotBytes: 100_000, maxMsgsPerSec: 90, now: () => clock.t, ...over });
  return { g, clock };
};
const hello = JSON.stringify({ v: 1, t: 'hello', simVersion: 'arena-1:17bb299428a4c9', room: 'ABCDE', token: 't'.repeat(40), role: 'host' });
const input = JSON.stringify({ v: 1, t: 'in', frames: Array.from({ length: 12 }, (_, i) => [1000 + i, 63]), ack: 990, tick: 1011, adv: 1.5 });

describe('message size', () => {
  it('real protocol messages are far below the cap', () => {
    expect(hello.length).toBeLessThan(400);
    expect(input.length).toBeLessThan(400);
    expect(mk().g.check(hello)).toBe('ok');
    expect(mk().g.check(input)).toBe('ok');
  });
  it('an oversized ordinary message is rejected', () => {
    expect(mk().g.check('x'.repeat(4097))).toBe('too-big');
    expect(mk().g.check(JSON.stringify({ v: 1, t: 'hello', junk: 'x'.repeat(5000) }))).toBe('too-big');
  });
  it('only a snapshot-looking message may be large (the Room then verifies it), up to its own cap, once per interval', () => {
    const snap = (n: number) => JSON.stringify({ v: 1, t: 'snapshot', tick: 60, state: 'x'.repeat(n) });
    expect(mk().g.check(snap(50_000))).toBe('large');
    expect(mk().g.check(snap(200_000))).toBe('too-big');
    const { g, clock } = mk();
    expect(g.check(snap(50_000))).toBe('large');
    expect(g.check(snap(50_000))).toBe('too-big'); // a second one straight away
    clock.t += 5001;
    expect(g.check(snap(50_000))).toBe('large');
    // a non-snapshot message that merely mentions snapshot later in the text is not exempt
    expect(mk().g.check(JSON.stringify({ v: 1, t: 'hello', pad: 'x'.repeat(6000), t2: '"t":"snapshot"' }))).toBe('too-big');
  });
});

describe('message rate', () => {
  it('a healthy client (about 65 msgs/s) is never limited', () => {
    const { g, clock } = mk();
    for (let i = 0; i < 65 * 30; i++) {
      clock.t += 1000 / 65;
      expect(g.check(input)).toBe('ok');
    }
  });
  it('a burst (tab wake-up catch-up) is tolerated up to two seconds of budget, then limited', () => {
    const { g } = mk();
    let ok = 0;
    for (let i = 0; i < 400; i++) if (g.check(input) === 'ok') ok++;
    expect(ok).toBe(180);
    expect(g.check(input)).toBe('rate');
  });
  it('sustained flooding stays limited, and recovers when the client calms down', () => {
    const { g, clock } = mk();
    let limited = 0;
    for (let i = 0; i < 1000; i++) {
      clock.t += 2; // 500 msgs/s
      if (g.check(input) === 'rate') limited++;
    }
    expect(limited).toBeGreaterThan(600); // 1000 msgs in 2 s: budget 180 burst + 90/s
    clock.t += 3000;
    expect(g.check(input)).toBe('ok');
  });
});

it('counts UTF-8 bytes for ordinary frames and snapshots, including astral characters', () => {
  const { g } = mk({ maxMessageBytes: 8, maxSnapshotBytes: 100 });
  expect(g.check('🏀🏀')).toBe('ok');
  expect(g.check('🏀🏀a')).toBe('too-big');
  expect(g.check(JSON.stringify({ t: 'snapshot', state: 'é'.repeat(40) }))).toBe('too-big');
});
