import { describe, expect, it } from 'vitest';
import { type Entry, parseLines, summarize } from './netlog-summary';

const T0 = 1_700_000_000_000;
const beat = (sec: number, o: Record<string, unknown> = {}): Entry => ({ type: 'heartbeat', w: T0 + sec * 1000, state: 'playing', side: 'away', intervalMs: 1000, tps: 60, hasFocus: true, visibility: 'visible', moveHeld: false, code: 0, sentMaxTick: sec * 60, ...o });

describe('parseLines', () => {
  it('skips blank and truncated lines', () => {
    expect(parseLines('{"type":"a"}\n\n{"type":"b"')).toEqual([{ type: 'a' }]);
  });
});

describe('summarize', () => {
  it('reports focus, keys, neutral fills and flags a fill while the client was focused', () => {
    const client: Entry[] = [
      { type: 'page_load', w: T0, href: 'http://x/online.html?room=ABCDE&role=guest', role: 'guest', userAgent: 'Chrome', simVersion: 'v1', shim: { rtt: 0 } },
      beat(1),
      beat(2),
      beat(3, { hasFocus: false, visibility: 'hidden' }),
      beat(4, { intervalMs: 4000 }),
      { type: 'key', w: T0 + 1500, dir: 'down', code: 'KeyA', repeat: false, accepted: true },
      { type: 'key', w: T0 + 1600, dir: 'down', code: 'KeyD', repeat: false, accepted: false, reason: 'modifier' },
      { type: 'control', w: T0 + 2000, tick: 100, from: 5, to: 6, reason: 'manual', manual: true, confirmed: true },
      { type: 'control', w: T0 + 2100, tick: 130, from: 6, to: 7, reason: 'auto', manual: false, confirmed: true },
      { type: 'control', w: T0 + 2200, tick: 150, from: 7, to: 6, reason: 'pickup', manual: false, confirmed: true },
      { type: 'rollback', w: T0 + 2100, from: 90, to: 98, depth: 8, kind: 'remote', side: 'home' },
      { type: 'anomaly', w: T0 + 2200, kind: 'input_while_unfocused' },
      { type: 'match_summary', w: T0 + 5000, why: 'end:finished', ticksSampled: 100, nonNeutralTicks: 25, nonNeutralPct: 25, neutralTicks: 75, rollbacks: 1, maxDepth: 8, stalls: 0, throttles: 0, remoteMispredicts: 3, remoteFrames: 90, score: { home: 1, away: 0 }, end: { reason: 'finished' } },
    ];
    const relay: Entry[] = [
      { type: 'join', t: T0, side: 'away', token: 'tk' },
      { type: 'fill', t: T0 + 2000, side: 'away', from: 30, to: 90, count: 61, reason: 'seat silent while peer ahead', silentMs: 700, fillAfterMs: 500, peerContig: 95 },
      { type: 'fill', t: T0 + 3000, side: 'away', from: 91, to: 120, count: 30, reason: 'seat silent while peer ahead', silentMs: 900, fillAfterMs: 500, peerContig: 125 },
      { type: 'hash_ok', t: T0 + 1000, tick: 60 },
      { type: 'end', t: T0 + 5000, reason: 'finished', contig: { away: 150 } },
      { type: 'frames', t: T0 + 500, side: 'away', contig: 100 },
    ];
    const text = summarize('ABCDE', [{ name: 'ABCDE-guest-1.jsonl', entries: client }], relay);
    expect(text).toContain('seat: away');
    expect(text).toContain('focus while playing: 75%');
    expect(text).toContain('1 accepted, 1 rejected (modifier:1)');
    expect(text).toContain('25% non-neutral');
    expect(text).toContain('t100: 5->6 [manual, confirmed]');
    expect(text).toContain('remote/home:1');
    expect(text).toContain('3 = 1 AUTO-switch');
    expect(text).toContain('1 manual, 1 ball pickup, 0 kickoff reset');
    expect(text).toContain('neutral fills: 2 (home 0 ticks, away 91 ticks)');
    expect(text).toContain('hash checks: 1 ok, 0 mismatch');
    // anomalies
    expect(text).toContain('although the client was focused+visible'); // fill at +2 s: client focused
    expect(text).toContain('hasFocus=false visibility=hidden'); // fill at +3 s: blurred => by design
    expect(text).toContain('WITHOUT keyboard focus');
    expect(text).toContain('heartbeat gap');
    expect(text).toContain('input_while_unfocused');
    expect(text).toContain('NOT accepted by the input layer');
    expect(text).toContain('sent inputs through tick 240 but the relay only accepted through 150');
  });

  it('says so when nothing is wrong or logs are missing', () => {
    expect(summarize('ABCDE', [], [])).toContain('no relay log found');
    const text = summarize('ABCDE', [{ name: 'f', entries: [beat(1), beat(2)] }], [{ type: 'hash_ok', t: T0 }]);
    expect(text).toContain('no match_summary line');
  });

  it('reports connection failures with a reason instead of silence', () => {
    const load: Entry = { type: 'page_load', w: T0, href: 'http://x/online.html?room=TESTA', role: 'host', userAgent: 'Chrome', simVersion: 'v1', shim: {} };
    const hellos: Entry[] = Array.from({ length: 12 }, (_, i) => ({ type: 'tx', w: T0 + i * 200, msg: 'hello' }));
    const rejected = summarize('TESTA', [{ name: 'f', entries: [load, ...hellos, { type: 'socket_close', w: T0 + 50 }, { type: 'connect_fail', w: T0 + 100, kind: 'room', status: 404, relay: 'ws://127.0.0.1:8787', room: 'TESTA' }] }], []);
    expect(rejected).toContain('relay rejected the room code (HTTP 404 on /ws/TESTA)');
    expect(rejected).toContain('12 hello message(s) sent');
    expect(rejected).toContain('handshake retry storm');
    const down = summarize('TESTA', [{ name: 'f', entries: [load, { type: 'connect_fail', w: T0 + 100, kind: 'unreachable', relay: 'ws://127.0.0.1:8787' }] }], []);
    expect(down).toContain('relay unreachable at ws://127.0.0.1:8787');
    const never = summarize('TESTA', [{ name: 'f', entries: [load, { type: 'socket_close', w: T0 + 10 }] }], []);
    expect(never).toContain('never joined');
    const invalid = summarize('TEST1', [{ name: 'f', entries: [{ type: 'room_invalid', w: T0, room: 'TEST1', suggestion: 'TESTK' }] }], []);
    expect(invalid).toContain('NEVER CONNECTED - invalid room code TEST1');
  });
});
