import { describe, expect, it } from 'vitest';
import { RollbackClient } from './rollback-client';
import { ToySim } from './testkit';
import type { Transport } from './transport';

const fakeTransport = () => {
  let onCls: () => void = () => {};
  const sent: string[] = [];
  const t: Transport = { kind: 'fake', send: (m) => sent.push(m), onMessage: () => {}, onClose: (cb) => (onCls = cb), close: () => {} };
  return { t, sent, close: () => onCls() };
};
const mk = (t: Transport, clock: { now: number }) =>
  new RollbackClient({ transport: t, now: () => clock.now, room: 'TESTA', token: 'tok', simVersion: 'v', createSim: (p) => new ToySim(p.seed, 100), sample: () => ({ move: { x: 0, y: 0 } }) });

describe('handshake retries', () => {
  it('keep retrying hello on an open transport that has not answered yet', () => {
    const f = fakeTransport();
    const clock = { now: 0 };
    const c = mk(f.t, clock);
    for (let i = 0; i < 25; i++) {
      clock.now += 200;
      c.pump();
    }
    expect(f.sent.length).toBeGreaterThan(10);
  });
  it('stop retrying (no 200 ms hello storm) once the transport is closed', () => {
    const f = fakeTransport();
    const clock = { now: 0 };
    const c = mk(f.t, clock);
    f.close(); // hard refusal, e.g. the relay answered 404 to the upgrade
    const before = f.sent.length;
    for (let i = 0; i < 100; i++) {
      clock.now += 200;
      c.pump();
    }
    expect(c.closed).toBe(true);
    expect(f.sent.length).toBe(before);
  });
});
