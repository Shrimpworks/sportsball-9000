import { describe, expect, it } from 'vitest';
import { canonicalIntent, decodeIntent, dirIndex, encodeIntent, packFrame, parseMessage, PROTOCOL_VERSION, send, unpackFrame, type MatchParams } from './protocol';
import type { Intent } from '../game/types';

describe('input codes', () => {
  const dirs = [[0, 0], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]] as const;
  it('round-trips all 9 directions x actions x sprint with canonical constants', () => {
    for (const [dx, dy] of dirs) {
      for (const action of [undefined, 'switch', 'shootOrCheck', 'pass'] as const) {
        for (const sprint of [false, true]) {
          const len = Math.hypot(dx, dy) || 1;
          const intent: Intent = { move: { x: dx / len, y: dy / len } };
          if (action) intent.action = action;
          if (sprint) intent.sprint = true;
          const code = encodeIntent(intent);
          expect(code).toBeLessThan(128);
          const back = decodeIntent(code);
          expect(back.action).toBe(action);
          expect(back.sprint).toBe(sprint ? true : undefined);
          expect(Math.sign(back.move.x)).toBe(Math.sign(dx));
          expect(Math.sign(back.move.y)).toBe(Math.sign(dy));
          expect(encodeIntent(back)).toBe(code);
        }
      }
    }
  });

  it('diagonals use the exact SQRT1_2 constant even if the sender used hypot', () => {
    const viaHypot = { move: { x: 1 / Math.hypot(1, 1), y: 1 / Math.hypot(1, 1) } };
    expect(canonicalIntent(viaHypot).move.x).toBe(Math.SQRT1_2);
    expect(dirIndex({ x: 0.2, y: 0.9 })).toBe(5); // dead zone ignores the small x
  });

  it('decodes to fresh objects and tolerates out-of-range codes', () => {
    const a = decodeIntent(3);
    a.move.x = 99;
    expect(decodeIntent(3).move.x).toBe(1);
    expect(decodeIntent(15).move).toEqual({ x: 0, y: 0 });
  });

  it('packs a 6-byte frame', () => {
    const b = packFrame(123456, 77, true);
    expect(b.length).toBe(6);
    expect(unpackFrame(b)).toEqual({ tick: 123456, code: 77, filled: true });
  });
});

describe('message parsing', () => {
  it('accepts every 32-bit match seed in a start message (regression: seeds >= 2^31 were rejected)', () => {
    for (const seed of [0, 12345, 2 ** 31, 2 ** 31 + 1, 4294967295]) {
      const m = parseMessage(send({ t: 'start', params: { seed, preset: 'x', difficulty: { home: 'pro', away: 'pro' }, inputDelay: 2 }, resume: false, side: 'home' }));
      expect(m?.t, `seed ${seed}`).toBe('start');
    }
    expect(parseMessage(send({ t: 'start', params: { seed: 2 ** 32, preset: 'x', difficulty: { home: 'pro', away: 'pro' }, inputDelay: 2 }, resume: false }))).toBeNull();
  });

  it("start's optional aiStyle: absent or a known style per side; anything else is refused", () => {
    const start = (aiStyle?: unknown) =>
      parseMessage(send({ t: 'start', params: { seed: 1, preset: 'x', difficulty: { home: 'pro', away: 'pro' }, inputDelay: 2, ...(aiStyle === undefined ? {} : { aiStyle }) } as MatchParams, resume: false }));
    expect(start()).not.toBeNull();
    expect(start({ home: 'attacking', away: 'standard' })).not.toBeNull();
    expect(start({ home: 'monster', away: 'standard' })).toBeNull();
    expect(start({ home: 'attacking' })).toBeNull();
    expect(start('attacking')).toBeNull();
    expect(start(null)).toBeNull();
  });

  it("hello's optional rejoin flag: only 'result' is valid (older relays ignore the field)", () => {
    const hello = { simVersion: 'v', room: 'ABCDE', token: 't' };
    expect(parseMessage(send({ t: 'hello', ...hello, rejoin: 'result' }))).toMatchObject({ rejoin: 'result' });
    expect(parseMessage(send({ t: 'hello', ...hello }))).not.toBeNull();
    expect(parseMessage(JSON.stringify({ v: PROTOCOL_VERSION, t: 'hello', ...hello, rejoin: 'lobby' }))).toBeNull();
    expect(parseMessage(JSON.stringify({ v: PROTOCOL_VERSION, t: 'hello', ...hello, rejoin: true }))).toBeNull();
  });

  it('accepts well-formed messages and rejects garbage without throwing', () => {
    expect(parseMessage(send({ t: 'ready' }))?.t).toBe('ready');
    expect(parseMessage(send({ t: 'in', frames: [[1, 3]], ack: 0 }))?.t).toBe('in');
    const bad = [
      '', 'x', '{}', '[]', 'null', '{"v":1}', `{"v":${PROTOCOL_VERSION},"t":"nope"}`, '{"v":99,"t":"ready"}',
      send({ t: 'in', frames: [[1, 999]], ack: 0 }), JSON.stringify({ v: PROTOCOL_VERSION, t: 'in', frames: 'x', ack: 0 }),
      JSON.stringify({ v: PROTOCOL_VERSION, t: 'conf', from: -1, ticks: [] }),
      JSON.stringify({ v: PROTOCOL_VERSION, t: 'hash', tick: 'a', h: 1, e: 0 }),
    ];
    for (const b of bad) expect(parseMessage(b)).toBeNull();
  });
});
